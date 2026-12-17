/** 社区版：平台工具链安装/下载实现已移出，不再下载任何平台专用运行时。 */
import { join } from 'node:path';
const NA = (fn, extra = {}) => ({
  ok: false, error: 'platform_not_available', reason: 'platform_not_available',
  message: '社区版未内置平台工具链（' + fn + '）。', installed: false, at: Date.now(), ...extra,
});
export const DOWNLOADS = [];
export const PY_INSTALLER = '';
export const bundledToolkitRoot = () => '';
export const toolkitDataDir = (root) => join(String(root ?? ''), 'toolkit');
export const toolkitConfigFile = (root) => join(String(root ?? ''), 'toolkit', 'config.json');
export const venvDir = (root) => join(String(root ?? ''), 'toolkit', '.venv');
export const venvPython = (root) => join(String(root ?? ''), 'toolkit', '.venv', 'Scripts', 'python.exe');
export const jobFile = (root) => join(String(root ?? ''), 'toolkit', 'job.json');
export const pyInstallJobFile = (root) => join(String(root ?? ''), 'toolkit', 'py-job.json');
export const setupLogFile = (root) => join(String(root ?? ''), 'toolkit', 'setup.log');
export const platform1SetupState = async () => NA('platform1SetupState');
export const detectDeps = async () => NA('detectDeps', { python: null, edge: null });
export const detectPython = async () => null;
export const detectEdge = async () => null;
export const startPrepare = async () => NA('startPrepare');
export const installPython = async () => NA('installPython');
export const readJob = async () => null;
export const readPyInstallJob = async () => null;
export const tailLog = async () => '';
export const ensureToolkitConfig = async () => NA('ensureToolkitConfig');
