/**
 * A fake of Alibaba Cloud Model Studio's DashScope native async image API,
 * for tests/qwen-image-session.spec.mjs. Built after fake-openai-images.mjs.
 *
 * An in-process HTTP server on a loopback port. A test relay is pointed at
 * it by tests/qwen-fake-preload.mjs (loaded with `node --import`, the base
 * URL in RELAY_E2E_QWEN_BASE_URL), so the relay's Qwen adapter
 * (server/services/image-provider-qwen.mjs) calls it in place of the
 * workspace host. It answers:
 *
 *  - `POST /api/v1/services/aigc/image-generation/generation` with
 *    `X-DashScope-Async: enable`: a new task, `{ output: { task_id,
 *    task_status: "PENDING" }, request_id }`. Without the header it answers
 *    400, as the async-only endpoint does;
 *  - `GET /api/v1/tasks/{task_id}`: the task one step further at each poll,
 *    PENDING → RUNNING → SUCCEEDED (or FAILED, on demand). A SUCCEEDED task
 *    names one result URL per image and the usage Qwen reports
 *    (`output_image_count`, `output_image_type`, `input_image_count`, …).
 *    An id it never made is UNKNOWN;
 *  - `GET /results/{task_id}/{n}.png`: the image, a real PNG of the size
 *    asked for ("W*H"; none: 1024x1024), one solid colour for a generation
 *    and another for an edit. The result links are signed in Model Studio,
 *    so they are fetched without the key: the fake records whether one came.
 *
 * On demand: `throttleNext()` answers the next creates with 429
 * (`Throttling.RateQuota`, nothing is made), `moderateNext()` with 400
 * `DataInspectionFailed`, `failTaskNext()` lets the next task end FAILED.
 *
 * Every request is recorded in `seen` (method, path, whether the key was the
 * fake's and the async header was set, and for a create the parameters and
 * the content parts the relay sent: the images by their MIME type and PNG
 * size, never their bytes). A key the fake does not know gets 401
 * `InvalidApiKey`.
 *
 * The key and the workspace id are invented and read as such.
 */

import http from "node:http";

import { listenOnFetchablePort } from "./helpers/fetchable-port.mjs";
import { readPngSize, solidPng } from "./fake-openai-images.mjs";

export const FAKE_QWEN_KEY = "sk-e2e-qwen-0000";
export const FAKE_QWEN_WORKSPACE = "ws-example0001";
export const FAKE_QWEN_MODEL = "qwen-image-3.5";

export const FAKE_QWEN_CREATE_PATH = "/api/v1/services/aigc/image-generation/generation";
const TASK_PREFIX = "/api/v1/tasks/";
const RESULT_PREFIX = "/results/";

// The size a missing size is answered with.
export const FAKE_QWEN_AUTO_SIZE = Object.freeze({ width: 1024, height: 1024 });
// Qwen's tier rule: an output area up to this is 1K, above it 2K.
const TIER_1K_MAX_AREA = 2_250_000;

export const FAKE_QWEN_COLOURS = Object.freeze({
  generation: Object.freeze([64, 150, 120]),
  edit: Object.freeze([200, 110, 60]),
});

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseNativeSize(value) {
  const match = /^(\d{1,5})\*(\d{1,5})$/.exec(String(value || "").trim());
  if (!match) return { ...FAKE_QWEN_AUTO_SIZE };
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** What a content part is, without its bytes: `{ kind: "text", text }` or `{ kind: "image", mime, png }`. */
function describePart(part) {
  if (part && typeof part.text === "string") return { kind: "text", text: part.text };
  if (part && typeof part.image === "string") {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.image);
    if (!match) return { kind: "image", form: "url", mime: null, png: null };
    return { kind: "image", form: "data", mime: match[1], png: readPngSize(Buffer.from(match[2], "base64")) };
  }
  return { kind: "other" };
}

/**
 * Starts the fake. `keys` the keys it answers; `pollsToFinish` how many
 * polls a task takes to end (the first one finds it RUNNING).
 * Resolves `{ baseUrl, seen, creates(), polls(taskId?), downloads(),
 * throttleNext(), moderateNext(), failTaskNext(), close() }`.
 */
export async function startFakeQwenImages({ keys = [FAKE_QWEN_KEY], pollsToFinish = 2 } = {}) {
  const seen = [];
  const known = new Set(keys);
  const tasks = new Map();
  let throttles = 0;
  let moderations = 0;
  let taskFailures = 0;
  let nextTask = 1;
  let nextRequest = 1;

  const requestId = () => `req-fake-${String(nextRequest++).padStart(4, "0")}`;

  function createTask(entry, res) {
    if (!entry.asyncHeader) {
      entry.status = 400;
      sendJson(res, 400, { code: "AccessDenied", message: "current user api does not support synchronous calls", request_id: requestId() });
      return;
    }
    if (throttles > 0) {
      throttles -= 1;
      entry.status = 429;
      sendJson(res, 429, { code: "Throttling.RateQuota", message: "Requests rate limit exceeded, please try again later.", request_id: requestId() });
      return;
    }
    if (moderations > 0) {
      moderations -= 1;
      entry.status = 400;
      sendJson(res, 400, { code: "DataInspectionFailed", message: "Input data may contain inappropriate content.", request_id: requestId() });
      return;
    }
    const taskId = `task-fake-${String(nextTask++).padStart(4, "0")}`;
    const { width, height } = parseNativeSize(entry.parameters?.size);
    const count = Math.max(1, Math.min(6, Math.trunc(Number(entry.parameters?.n) || 1)));
    const inputImages = entry.parts.filter((part) => part.kind === "image").length;
    tasks.set(taskId, {
      taskId,
      polls: 0,
      width,
      height,
      count,
      inputImages,
      colour: inputImages ? FAKE_QWEN_COLOURS.edit : FAKE_QWEN_COLOURS.generation,
      fail: taskFailures > 0 ? (taskFailures -= 1, true) : false,
    });
    entry.status = 200;
    entry.taskId = taskId;
    sendJson(res, 200, { output: { task_id: taskId, task_status: "PENDING" }, request_id: requestId() });
  }

  function pollTask(entry, res, baseUrl) {
    const taskId = decodeURIComponent(entry.path.slice(TASK_PREFIX.length));
    entry.taskId = taskId;
    const task = tasks.get(taskId);
    entry.status = 200;
    if (!task) {
      entry.taskStatus = "UNKNOWN";
      sendJson(res, 200, { output: { task_id: taskId, task_status: "UNKNOWN" }, request_id: requestId() });
      return;
    }
    task.polls += 1;
    if (task.polls < pollsToFinish) {
      entry.taskStatus = "RUNNING";
      sendJson(res, 200, { output: { task_id: taskId, task_status: "RUNNING" }, request_id: requestId() });
      return;
    }
    if (task.fail) {
      entry.taskStatus = "FAILED";
      sendJson(res, 200, {
        output: { task_id: taskId, task_status: "FAILED", code: "InternalError", message: "The fake was asked to fail this task." },
        request_id: requestId(),
      });
      return;
    }
    entry.taskStatus = "SUCCEEDED";
    const tier = task.width * task.height <= TIER_1K_MAX_AREA ? "1k" : "2k";
    sendJson(res, 200, {
      output: {
        task_id: taskId,
        task_status: "SUCCEEDED",
        results: Array.from({ length: task.count }, (_, index) => ({ url: `${baseUrl}${RESULT_PREFIX}${taskId}/${index + 1}.png` })),
      },
      usage: {
        output_width: task.width,
        output_height: task.height,
        input_image_count: task.inputImages,
        output_image_count: task.count,
        ...(task.inputImages ? { input_image_type: `qima_input_${tier}` } : {}),
        output_image_type: `qima_output_${tier}`,
      },
      request_id: requestId(),
    });
  }

  function download(entry, res) {
    const match = /^\/results\/([^/]+)\/(\d+)\.png$/.exec(entry.path);
    const task = match ? tasks.get(decodeURIComponent(match[1])) : null;
    if (!task || Number(match[2]) < 1 || Number(match[2]) > task.count) {
      entry.status = 404;
      sendJson(res, 404, { code: "NoSuchKey", message: "The specified key does not exist." });
      return;
    }
    entry.taskId = task.taskId;
    entry.status = 200;
    const png = solidPng(task.width, task.height, task.colour);
    res.writeHead(200, { "content-type": "image/png", "content-length": String(png.length) });
    res.end(png);
  }

  let baseUrl = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const authorization = String(req.headers.authorization || "");
    const entry = {
      method: req.method,
      path: url.pathname,
      withKey: Boolean(authorization),
      knownKey: known.has(authorization.replace(/^Bearer\s+/i, "")),
      asyncHeader: String(req.headers["x-dashscope-async"] || "").toLowerCase() === "enable",
      at: Date.now(),
      status: null,
    };
    seen.push(entry);
    try {
      const body = await readBody(req);
      // The result links need no key: they are signed.
      if (req.method === "GET" && url.pathname.startsWith(RESULT_PREFIX)) {
        download(entry, res);
        return;
      }
      if (!entry.knownKey) {
        entry.status = 401;
        sendJson(res, 401, { code: "InvalidApiKey", message: "Invalid API-key provided.", request_id: requestId() });
        return;
      }
      if (req.method === "POST" && url.pathname === FAKE_QWEN_CREATE_PATH) {
        let parsed = {};
        try { parsed = JSON.parse(body.toString("utf8") || "{}"); } catch { parsed = {}; }
        const messages = Array.isArray(parsed?.input?.messages) ? parsed.input.messages : [];
        const content = Array.isArray(messages[0]?.content) ? messages[0].content : [];
        Object.assign(entry, {
          model: String(parsed?.model || ""),
          messages: messages.length,
          role: String(messages[0]?.role || ""),
          parts: content.map(describePart),
          parameters: parsed?.parameters && typeof parsed.parameters === "object" ? parsed.parameters : {},
        });
        entry.prompt = entry.parts.filter((part) => part.kind === "text").map((part) => part.text).join("\n");
        createTask(entry, res);
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith(TASK_PREFIX)) {
        pollTask(entry, res, baseUrl);
        return;
      }
      entry.status = 404;
      sendJson(res, 404, { code: "NotFound", message: `Unknown request URL: ${req.method} ${url.pathname}.`, request_id: requestId() });
    } catch (error) {
      entry.status = 500;
      entry.error = String(error?.message || error);
      if (!res.headersSent) sendJson(res, 500, { code: "InternalError", message: "The fake failed to read the request." });
      else res.destroy();
    }
  });

  const port = await listenOnFetchablePort(server, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    server,
    seen,
    baseUrl,
    /** The create requests, in order (a refused one too). */
    creates: () => seen.filter((entry) => entry.method === "POST" && entry.path === FAKE_QWEN_CREATE_PATH),
    /** The task polls, or those of one task. */
    polls: (taskId = "") => seen.filter((entry) => entry.method === "GET" && entry.path.startsWith(TASK_PREFIX) && (!taskId || entry.taskId === taskId)),
    /** The result downloads. */
    downloads: () => seen.filter((entry) => entry.method === "GET" && entry.path.startsWith(RESULT_PREFIX)),
    /** The next `count` creates are refused with 429 (nothing is made). */
    throttleNext: ({ count = 1 } = {}) => { throttles += count; },
    /** The next `count` creates are refused as DataInspectionFailed. */
    moderateNext: ({ count = 1 } = {}) => { moderations += count; },
    /** The next `count` tasks end FAILED. */
    failTaskNext: ({ count = 1 } = {}) => { taskFailures += count; },
    close: () => {
      server.closeAllConnections?.();
      return new Promise((done) => server.close(done));
    },
  };
}
