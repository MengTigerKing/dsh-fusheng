// The renderer and host share a closed list. Never pass native error details
// or user-provided values to the diagnostics log.
export const QWEN_KEY_ERRORS = Object.freeze({
  QWEN_KEY_MISSING: '本机还没有密钥，请先保存百炼 API Key。',
  QWEN_KEY_UNAVAILABLE: 'Windows 加密服务不可用。请用当前用户重新登录 Windows 后再试。',
  QWEN_KEY_DECRYPT: '本机无法解密旧密钥。换电脑、切换 Windows 用户或配置损坏后，请重新输入并保存 API Key。',
  QWEN_KEY_INVALID: '已保存的密钥或音色记录损坏。请重新保存 API Key，再选择音色。',
  QWEN_KEY_ENCRYPT: 'Windows 未能加密新配置。请重新登录 Windows 后再保存。',
  QWEN_KEY_READ: '读取密钥文件失败。请检查悬浮窗配置目录的读取权限和磁盘状态。',
  QWEN_KEY_WRITE: '写入密钥文件失败。请检查悬浮窗配置目录的写入权限和磁盘空间。',
  QWEN_KEY_REPLACE: '无法替换旧密钥文件。请关闭其他助手实例，检查目录写入权限后重试。',
  QWEN_KEY_CLEAR: '无法删除密钥文件。请检查文件占用和删除权限。',
  QWEN_KEY_PATH: '密钥文件路径无效。请检查悬浮窗配置目录是否存在、所在磁盘是否可用。',
  QWEN_KEY_ACCESS: '密钥文件访问受限。请检查当前 Windows 用户的读写权限及文件占用。',
  QWEN_KEY_BUSY: '密钥文件被占用。请关闭其他助手实例后重试。',
  QWEN_KEY_FULL: '配置目录所在磁盘空间或配额不足。请释放空间后重新保存。',
  QWEN_KEY_UNKNOWN: '处理本机密钥配置失败。请重启语音助手并检查运行日志。',
  QWEN_KEY_IPC: '无法连接悬浮窗的密钥设置服务。请在 DSH 中重新启用语音助手。',
});

export function isQwenKeyError(code) {
  return typeof code === 'string' && Object.hasOwn(QWEN_KEY_ERRORS, code);
}
