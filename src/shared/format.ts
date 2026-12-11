export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtElapsed(s: number): string {
  const i = Math.floor(s);
  if (i < 60) return `${i}s`;
  if (i < 3600) return `${Math.floor(i / 60)}m ${i % 60}s`;
  return `${Math.floor(i / 3600)}h ${Math.floor((i % 3600) / 60)}m`;
}

/** "2026-12-11 20:51 +02:00": this host's local date, time and UTC offset. Plain Date getters, not Intl: Intl's first call
 *  costs 32-61 ms in a cold process (the prompt hook's clockLine measures this). */
export function localStamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}
