// In place of sendtx: takes payments of aa.., and does not see the others come round
export async function sendtx(hex, network, options) {
  console.log(`sendtx: ${hex.slice(0, 2)} ${network} ${JSON.stringify(options)}`);
  if (hex.startsWith('aa')) return 'cc'.repeat(32);
  throw new Error('no other node has announced it');
}
