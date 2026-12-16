export function parseMicro(value: unknown) {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) throw new Error('Aigis 金额格式无效');
  return BigInt(value);
}

function decimal(value: bigint, digits: number) {
  const abs = value < 0n ? -value : value;
  const frac = (abs % 1000000n).toString().padStart(6, '0').slice(0, digits);
  return `${abs / 1000000n}.${frac}`;
}

export function formatCny(value: bigint) {
  const [whole, frac] = decimal(value, 2).split('.');
  return `${value < 0n ? '-' : ''}¥${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

/** 只在 Magpie 数值边界转换，保留 1 micro 的正余额。 */
export function amount(value: bigint) {
  if (value <= 0n) return 0;
  const n = Number(decimal(value, 6));
  if (!Number.isFinite(n)) throw new Error('Aigis 金额超出显示范围');
  return n;
}
