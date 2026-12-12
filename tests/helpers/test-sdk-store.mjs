// For a unit test that reads a real process's identity: on Windows that asks
// the kernel through koffi, which a checkout no longer has in node_modules.
// Until the test ends, this process's OAR_SDK_DIR names the checkout's test SDK
// folder (`npm run test:sdks` fills koffi there on Windows), which
// loadRelayKoffi reads as its store; then it is put back key by key. Outside a
// git checkout nothing changes.
import { resolveTestSdkDir } from "../../server/services/agent-sdk-paths.mjs";

export function useTestSdkStore(t, { env = process.env } = {}) {
  const dir = resolveTestSdkDir({ env });
  if (!dir) return null;
  const saved = env.OAR_SDK_DIR;
  env.OAR_SDK_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete env.OAR_SDK_DIR;
    else env.OAR_SDK_DIR = saved;
  });
  return dir;
}
