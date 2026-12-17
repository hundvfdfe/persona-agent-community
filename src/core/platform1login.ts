/** 社区版：登录态相关实现已移出（不内置任何浏览器登录流程）。 */
const NA = (fn, extra = {}) => ({
  ok: false, error: 'platform_not_available', reason: 'platform_not_available',
  message: '社区版未内置平台登录（' + fn + '）。', installed: false, loggedIn: false, at: Date.now(), ...extra,
});
export const platform1LoginState = async () => NA('platform1LoginState');
export const startPlatform1Login = async () => NA('startPlatform1Login');
export const mirrorSession = async () => NA('mirrorSession');
export const resolveToolkit = async () => '';
