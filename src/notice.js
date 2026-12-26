// Notices while the page is out of sight: in its title, and as a message from the browser if that is `allowed`.
const TITLE = document.title;
export const canNotify = () => 'Notification' in window && 'serviceWorker' in navigator;

// tag: a later notice with the same one replaces this one
export function notice(text, tag, allowed) {
  if (!document.hidden) return;
  document.title = `${text} · Testnet5 wallet`;
  if (allowed && canNotify() && Notification.permission === 'granted') navigator.serviceWorker.register('notices.js')
    .then(() => navigator.serviceWorker.ready).then((r) => r.showNotification(text, { tag, icon: 'icon-192.png', body: 'Testnet5 wallet: test coins' })).catch(() => {});
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = TITLE; });
