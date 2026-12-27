// In place of sendtx: takes payments of a.., and after a while gives up on the others
export async function sendtx(hex, network, options) {
  console.log(`sendtx: ${hex.slice(0, 2)} ${network} ${JSON.stringify(options)}`);
  if (hex.startsWith('a')) return 'cc'.repeat(32);
  await new Promise((r) => setTimeout(r, 500));
  console.log(`gave up: ${hex.slice(0, 2)}`);
  throw new Error('no other node has announced it');
}
