// Yerel bildirimler (Android ve iOS uygulaması): günün kartı ve Yeni Ay / Dolunay hatırlatması.
// Sunucu kullanılmaz; uygulama her açılışta önümüzdeki 21 günü telefona kurar. Web'de bu modül sessizce devre dışıdır.
// Kurallar: günde en fazla 1 bildirim, 22:00–08:00 arası saat seçilemez, tam zamanlı alarm izni istenmez.
import { gok, istGun, gunKartiSira } from "../shared/harita.js";

const ANAHTAR = "logos.bildirim";
const GUN = 21, ID0 = 7000, KANAL = "gunluk";
const SAATLER = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];
let hazirlandi = false;

const eklenti = () => {
  const C = window.Capacitor; if (!C?.isNativePlatform?.()) return null;
  const P = C.Plugins?.LocalNotifications || C.registerPlugin?.("LocalNotifications");
  return P?.schedule ? P : null;
};
export const destek = () => !!eklenti();
export const saatler = () => SAATLER;

export function ayar() {
  let a = {}; try { a = JSON.parse(localStorage.getItem(ANAHTAR) || "{}"); } catch {}
  return { acik: !!a.acik, saat: SAATLER.includes(a.saat) ? a.saat : 9, gok: a.gok !== false, soruldu: !!a.soruldu };
}
function kaydet(a) { try { localStorage.setItem(ANAHTAR, JSON.stringify(a)); } catch {} }

export async function izinDurumu() {
  const P = eklenti(); if (!P) return "yok";
  try { return (await P.checkPermissions()).display; } catch { return "yok"; } // granted | denied | prompt | prompt-with-rationale
}
async function izinIste() {
  const P = eklenti(); if (!P) return false;
  try { return (await P.requestPermissions()).display === "granted"; } catch { return false; }
}

// Bir günün (Türkiye günü) içinde Ay'ın evresi: Yeni Ay ya da Dolunay anı o güne düşüyorsa döner.
function ayOlayi(gun) {
  const bas = gun * 864e5 - 3 * 36e5, son = bas + 864e5;
  const u1 = gok(bas).uz, u2 = gok(son).uz;
  if (u1 > u2) return "yeniAy";              // 360 → 0 geçişi
  if (u1 < 180 && u2 >= 180) return "dolunay";
  return null;
}

/**
 * Önümüzdeki günleri yeniden kurar. kart(gun) → { ad, anahtar } (uygulamanın etkin dilinde).
 * metin(anahtar, degiskenler) → çeviri.
 */
export async function planla({ kart, metin }) {
  const P = eklenti(); if (!P) return;
  await iptal();
  const a = ayar(); if (!a.acik) return;
  if ((await izinDurumu()) !== "granted") return;
  if (!hazirlandi) {
    hazirlandi = true;
    try { await P.createChannel({ id: KANAL, name: metin("hb.kanal"), description: metin("hb.kanalAlt"), importance: 3, visibility: 1 }); } catch {}
  }
  const simdi = Date.now(), liste = [];
  for (let i = 0; i < GUN + 1 && liste.length < GUN; i++) {
    const at = new Date(); at.setHours(a.saat, 0, 0, 0); at.setDate(at.getDate() + i);
    if (at.getTime() < simdi + 60e3) continue;
    const gun = istGun(at.getTime()), k = kart(gunKartiSira(gun)), olay = a.gok ? ayOlayi(gun) : null;
    liste.push({
      id: ID0 + liste.length,
      title: olay ? metin("hb." + olay) : metin("hb.baslik"),
      body: olay ? metin("hb.olayGovde", { k: k.ad }) : k.anahtar ? metin("hb.govde", { k: k.ad, a: k.anahtar }) : k.ad,
      schedule: { at, allowWhileIdle: true },
      isExactNotification: false,
      channelId: KANAL, smallIcon: "ic_stat_logos", iconColor: "#d65a4f",
      extra: { hedef: "gun" },
    });
  }
  try { await P.schedule({ notifications: liste }); } catch {}
}

export async function iptal() {
  const P = eklenti(); if (!P) return;
  try {
    const { notifications = [] } = await P.getPending();
    const bizim = notifications.filter(n => n.id >= ID0 && n.id < ID0 + 100).map(n => ({ id: n.id }));
    if (bizim.length) await P.cancel({ notifications: bizim });
  } catch {}
}

/** Ayarı değiştirir; açarken izin ister. Döner: izin verildi mi / ayar ne oldu */
export async function ayarla(degisim, yeniden) {
  const a = { ...ayar(), ...degisim, soruldu: true };
  if (degisim.acik && (await izinDurumu()) !== "granted" && !(await izinIste())) { a.acik = false; kaydet(a); return false; }
  kaydet(a); await yeniden(); return true;
}

/** İlk okumadan sonra bir kez sorulmalı mı? */
export async function sorulmali() {
  if (!eklenti() || ayar().soruldu) return false;
  const d = await izinDurumu(); return d !== "denied" && d !== "yok";
}
export function soruldu() { kaydet({ ...ayar(), soruldu: true }); }

/** Bildirime dokunulunca çağrılır */
export function dinle(cb) {
  const P = eklenti(); if (!P) return;
  try { P.addListener("localNotificationActionPerformed", e => cb(e?.notification?.extra?.hedef)); } catch {}
}
