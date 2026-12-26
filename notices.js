// The wallet's notices: Chrome on Android shows them only through a service worker. Registered when notices are
// switched on in the wallet; it keeps nothing and handles no requests.
self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  ev.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((open) => {
    const wallet = open.find((c) => new URL(c.url).pathname.endsWith('/wallet.html'));
    return wallet ? wallet.focus() : self.clients.openWindow('wallet.html');
  }));
});
