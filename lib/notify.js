const { execFile } = require('child_process');

// Native desktop notification (macOS Notification Center; notify-send on Linux). Best effort.
function notify(title, message, subtitle = '') {
  const clean = (s) => String(s || '').replace(/["\\]/g, "'").slice(0, 220);
  if (process.platform === 'darwin') {
    const script = `display notification "${clean(message)}" with title "${clean(title)}"${
      subtitle ? ` subtitle "${clean(subtitle)}"` : ''
    } sound name "Glass"`;
    execFile('osascript', ['-e', script], () => {});
  } else if (process.platform === 'linux') {
    execFile('notify-send', [clean(title), clean(message)], () => {});
  }
}

module.exports = notify;
