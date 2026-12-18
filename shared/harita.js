// Gökyüzü hesabı ve burç kuşağı çizimi (dış servis yok). logosmyths.com'daki gunluk.js ile aynı yöntem.
// Güneş, Ay, Merkür–Neptün (düşük hassasiyet; gezegenlerde ~1–2°) ve ortalama Ay düğümleri.
// Doğum haritasında Güneş, Ay ve yükselen natal.js'in daha hassas hesabıyla değiştirilir.
const rad = x => x * Math.PI / 180, m360 = x => ((x % 360) + 360) % 360;
export const BURC_GLIF = ["♈", "♉", "♊", "♋", "♌", "♍", "♎", "♏", "♐", "♑", "♒", "♓"].map(g => g + "︎");
// Cisim sırası (listeler ve metinler bu sırayı kullanır): Güneş, Ay, Merkür, Venüs, Mars, Jüpiter, Satürn, Uranüs, Neptün, Kuzey düğüm, Güney düğüm
export const CISIM_GLIF = ["☉", "☽", "☿", "♀", "♂", "♃", "♄", "♅", "♆", "☊", "☋"];

export function gok(t, dugum) {
  const d = (t - Date.UTC(2000, 0, 1, 12)) / 864e5, ds = d + 1.5;
  const g = rad(357.528 + 0.9856003 * d);
  const gunes = m360(280.460 + 0.9856474 * d + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g));
  const Lm = 218.316 + 13.176396 * d, M = rad(134.963 + 13.064993 * d), D = rad(297.850 + 12.190749 * d);
  const ay = m360(Lm + 6.289 * Math.sin(M) - 1.274 * Math.sin(2 * D - M) + 0.658 * Math.sin(2 * D) - 0.186 * Math.sin(g));
  const yorunge = (N, i, w, a, e, Mo) => {
    N = rad(N); i = rad(i); w = rad(w); Mo = rad(m360(Mo));
    let E = Mo + e * Math.sin(Mo) * (1 + e * Math.cos(Mo));
    for (let k = 0; k < 6; k++) E -= (E - e * Math.sin(E) - Mo) / (1 - e * Math.cos(E));
    const xv = a * (Math.cos(E) - e), yv = a * Math.sqrt(1 - e * e) * Math.sin(E);
    const v = Math.atan2(yv, xv), r = Math.hypot(xv, yv), u = v + w;
    return [r * (Math.cos(N) * Math.cos(u) - Math.sin(N) * Math.sin(u) * Math.cos(i)), r * (Math.sin(N) * Math.cos(u) + Math.cos(N) * Math.sin(u) * Math.cos(i))];
  };
  const yer = yorunge(0, 0, 282.9404 + 4.70935e-5 * ds, 1, 0.016709 - 1.151e-9 * ds, 356.0470 + 0.9856002585 * ds);
  const P = [
    ["☿", "#b9c3d6", 48.3313 + 3.24587e-5 * ds, 7.0047, 29.1241 + 1.01444e-5 * ds, 0.387098, 0.205635, 168.6562 + 4.0923344368 * ds],
    ["♀", "#f2d79b", 76.6799 + 2.46590e-5 * ds, 3.3946, 54.8910 + 1.38374e-5 * ds, 0.723330, 0.006773, 48.0052 + 1.6021302244 * ds],
    ["♂", "#e0705a", 49.5574 + 2.11081e-5 * ds, 1.8497, 286.5016 + 2.92961e-5 * ds, 1.523688, 0.093405, 18.6021 + 0.5240207766 * ds],
    ["♃", "#e9c58a", 100.4542 + 2.76854e-5 * ds, 1.3030, 273.8777 + 1.64505e-5 * ds, 5.20256, 0.048498, 19.8950 + 0.0830853001 * ds],
    ["♄", "#d4c08e", 113.6634 + 2.38980e-5 * ds, 2.4886, 339.3939 + 2.97661e-5 * ds, 9.55475, 0.055546, 316.9670 + 0.0334442282 * ds],
    ["♅", "#9fd3e0", 74.0005 + 1.3978e-5 * ds, 0.7733, 96.6612 + 3.0565e-5 * ds, 19.18171, 0.047318, 142.5905 + 0.011725806 * ds],
    ["♆", "#8ea6f0", 131.7806 + 3.0173e-5 * ds, 1.7700, 272.8461 - 6.027e-6 * ds, 30.05826, 0.008606, 260.2471 + 0.005995147 * ds],
  ].map(([gl, renk, ...el]) => { const h = yorunge(...el); return [gl, renk, m360(Math.atan2(h[1] + yer[1], h[0] + yer[0]) * 180 / Math.PI)]; });
  const uz = m360(ay - gunes);
  const K = m360(125.0445479 - 1934.1362891 * (d / 36525)), dug = dugum ? [["☊", "#c9a85a", K], ["☋", "#a3a5c4", m360(K + 180)]] : [];
  return { gunes, ay, uz, aydin: Math.round((1 - Math.cos(rad(uz))) / 2 * 100), dugum: K, cisimler: [["☉", "#ffcf6b", gunes], ["☽", "#efe3c2", ay], ...P, ...dug] };
}

// Tohumlu rastgele sayı: aynı gün / aynı kişi için aynı yıldızlar
export const tohum = s => () => { s |= 0; s = s + 0x6D2B79F5 | 0; let x = Math.imul(s ^ s >>> 15, 1 | s); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296; };

const SEMBOL = '"Segoe UI Symbol","Noto Sans Symbols 2","Noto Sans Symbols","DejaVu Sans",sans-serif';
// Burç kuşağı haritası: Koç solda, boylam saat yönünün tersine artar. yk: yükselen boylamı (varsa ASC çizgisi çizilir)
export function harita(x, cx, cy, R, G, seed, sKat, yk = null) {
  const nok = (lon, r) => { const a = Math.PI + rad(lon); return [cx + r * Math.cos(a), cy - r * Math.sin(a)]; };
  const rnd = tohum(seed * 9973);
  x.save();
  const bg = x.createRadialGradient(cx, cy - R * .2, R * .1, cx, cy, R);
  bg.addColorStop(0, "#26306a"); bg.addColorStop(1, "#11152e");
  x.fillStyle = bg; x.beginPath(); x.arc(cx, cy, R, 0, 7); x.fill();
  x.beginPath(); x.arc(cx, cy, R * .76, 0, 7); x.clip();
  for (let i = 0; i < 140; i++) {
    const a = rnd() * 7, r = Math.sqrt(rnd()) * R * .76, b = rnd();
    x.fillStyle = `rgba(241,234,219,${.25 + b * .6})`; x.beginPath(); x.arc(cx + r * Math.cos(a), cy + r * Math.sin(a), (b > .93 ? 1.9 : .9) * sKat, 0, 7); x.fill();
  }
  for (let k = 0; k < 3; k++) {
    let p = [cx + (rnd() - .5) * R, cy + (rnd() - .5) * R]; x.strokeStyle = "#c9a85a40"; x.lineWidth = sKat; x.beginPath(); x.moveTo(...p);
    for (let j = 0; j < 4; j++) { p = [p[0] + (rnd() - .5) * R * .45, p[1] + (rnd() - .5) * R * .45]; x.lineTo(...p); x.fillStyle = "#f1eadbcc"; x.fillRect(p[0] - sKat, p[1] - sKat, 2 * sKat, 2 * sKat); }
    x.stroke();
  }
  x.restore();
  x.strokeStyle = "#c9a85a99"; x.lineWidth = 1.2 * sKat;
  [R, R * .76].forEach(r => { x.beginPath(); x.arc(cx, cy, r, 0, 7); x.stroke(); });
  x.textAlign = "center"; x.textBaseline = "middle"; x.fillStyle = "#e7d3a1"; x.font = `${R * .11}px ${SEMBOL}`;
  for (let i = 0; i < 12; i++) {
    const [a1, b1] = nok(i * 30, R * .76), [a2, b2] = nok(i * 30, R);
    x.beginPath(); x.moveTo(a1, b1); x.lineTo(a2, b2); x.stroke();
    const [gx, gy] = nok(i * 30 + 15, R * .88); x.fillText(BURC_GLIF[i], gx, gy);
  }
  if (yk !== null && yk !== undefined) { // yükselen (ASC) çizgisi
    const [a1, b1] = nok(yk, R * .2), [a2, b2] = nok(yk, R);
    x.save(); x.strokeStyle = "#d65a4f"; x.lineWidth = 2 * sKat; x.setLineDash([6 * sKat, 4 * sKat]); x.beginPath(); x.moveTo(a1, b1); x.lineTo(a2, b2); x.stroke(); x.restore();
    const [tx, ty] = nok(yk, R * .3); x.fillStyle = "#d65a4f"; x.font = `700 ${R * .06}px sans-serif`; x.fillText("ASC", tx, ty);
  }
  const s = [...G.cisimler].sort((a, b) => a[2] - b[2]); let onceki = -99, kat = 0;
  s.forEach(([gl, renk, lon]) => {
    kat = lon - onceki < 9 ? (kat + 1) % 3 : 0; onceki = lon;
    const r = R * (.6 - kat * .13), [px, py] = nok(lon, r), [tx, ty] = nok(lon, R * .76), [ux, uy] = nok(lon, R * .7);
    x.strokeStyle = renk; x.lineWidth = 1.4 * sKat; x.beginPath(); x.moveTo(tx, ty); x.lineTo(ux, uy); x.stroke();
    x.fillStyle = "#0e1124cc"; x.beginPath(); x.arc(px, py, R * .075, 0, 7); x.fill();
    x.strokeStyle = renk + "88"; x.beginPath(); x.arc(px, py, R * .075, 0, 7); x.stroke();
    x.fillStyle = renk; x.font = `${R * (gl === "☉" || gl === "☽" ? .1 : .085)}px ${SEMBOL}`; x.fillText(gl + "︎", px, py + sKat);
  });
}

// Türkiye günü (UTC+3) ve günün kartı sırası: herkes aynı gün aynı kartı görür; 36 günde her kart bir kez (sitedeki ile aynı)
export const istGun = (t = Date.now()) => Math.floor((t + 3 * 36e5) / 864e5);
export const gunKartiSira = (gun = istGun()) => ((gun * 13 + 5) % 36 + 36) % 36;
