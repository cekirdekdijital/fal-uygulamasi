// Mağaza abonelikleri ve okuma kredileri: Android'de Google Play, iOS'ta App Store (web'de satın alma yoktur).
// Satın alma @capgo/native-purchases eklentisiyle yapılır; plan ya da kredi sunucuda doğrulanıp kullanıcının hesabına tanımlanır.
// Android: belge Google'a doğrulatılır; abonelik sunucuda onaylanır (acknowledge), kredi sunucuda tüketilir (consume).
// iOS: StoreKit 2 işleminin Apple imzalı JWS belgesi sunucuda doğrulanır; işlem, sunucu kaydettikten SONRA cihazda kapatılır
// (finishTransaction). Sunucuya ulaşılamazsa işlem açık kalır ve sonraki açılışta / geri yüklemede yeniden gönderilir.
import { CONFIG } from "../app.config.js";
import { PLAY_URUN, PLAY_PLAN, PLAY_PLANLAR, DENEME_TEKLIF, KREDI_URUN, playUrunu, IOS_ABONELIK, iosUrunu } from "../shared/katmanlar.js";
import * as H from "./hesap.js";

const yerelMi = () => !!window.Capacitor?.isNativePlatform?.();
const NP = () => { const C = window.Capacitor; if (!yerelMi()) return null; return C.Plugins?.NativePurchases || C.registerPlugin?.("NativePurchases") || null; };
export const iosMu = () => window.Capacitor?.getPlatform?.() === "ios";
export const magaza = () => !yerelMi() ? "" : iosMu() ? "appstore" : "play";
export const odemeVar = () => !!CONFIG.STORE_READY && yerelMi() && !!NP() && (!iosMu() || !!CONFIG.IOS_STORE_READY);
// iOS: işlemler otomatik kapatılmasın (kredi/plan sunucuya yazılmadan kapanırsa kaybolur)
let ayarP = null;
const iosHazir = () => ayarP ||= NP().configure?.({ autoFinishTransactions: false }).catch(() => {}) || Promise.resolve();

// Sunucudaki karma ile aynı: sha256("logos:" + uid), onaltılık
async function hesapKarmasi(uid) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("logos:" + uid));
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 64);
}

// Sunucudaki hesapUuid ile aynı: App Store appAccountToken'ı UUID biçiminde olmalı
async function hesapUuid(uid) {
  const h = (await hesapKarmasi(uid)).slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// Play'deki abonelik teklifleri. Android'de her temel plan ve her teklif ayrı bir kayıt olarak gelir:
// identifier = temel plan ("aylik" / "haftalik"), planIdentifier = ürün (logos_altin), offerId = teklif (deneme için "deneme-3gun").
async function abonelikTeklifleri() {
  const { products } = await NP().getProducts({ productIdentifiers: Object.keys(PLAY_URUN), productType: "subs" });
  return (products || []).map(p => ({ urun: PLAY_URUN[p.planIdentifier] ? p.planIdentifier : p.identifier, plan: PLAY_PLANLAR.includes(p.identifier) ? p.identifier : PLAY_PLAN, teklif: p.offerId || "", fiyat: p.priceString, token: p.offerToken }))
    .filter(x => PLAY_URUN[x.urun]);
}

// Güncel fiyatlar (Google'ın gösterdiği biçim): { gumus: { aylik: "124,99 TL", haftalik: "34,99 TL" }, ..., deneme: { altin: true }, kredi: { logos_kredi_3: "34,99 TL" } }
let fiyatOnbellek = null;
export async function playFiyatlari() {
  if (!odemeVar()) return {};
  if (fiyatOnbellek) return fiyatOnbellek;
  const f = { deneme: {}, kredi: {} };
  if (iosMu()) {
    try {
      await iosHazir();
      const { products } = await NP().getProducts({ productIdentifiers: [...Object.keys(IOS_ABONELIK), ...Object.keys(KREDI_URUN)] });
      for (const p of products || []) {
        const a = IOS_ABONELIK[p.identifier];
        if (a && p.priceString) { f[a.katman] = f[a.katman] || {}; f[a.katman][a.plan] = p.priceString;
          if (p.introductoryPrice && p.introEligibility === 2) f.deneme[a.katman] = true; } // 2 = ELIGIBLE (StoreKit isEligibleForIntroOffer)
        else if (KREDI_URUN[p.identifier] && p.priceString) f.kredi[p.identifier] = p.priceString;
      }
    } catch {}
    return (fiyatOnbellek = f);
  }
  try {
    for (const x of await abonelikTeklifleri()) {
      const k = PLAY_URUN[x.urun]; f[k] = f[k] || {};
      if (!x.teklif && x.fiyat) f[k][x.plan] = x.fiyat;
      if (x.teklif === DENEME_TEKLIF) f.deneme[k] = true; // Play yalnızca hak kazananlara gösterir
    }
  } catch {}
  try {
    const { products } = await NP().getProducts({ productIdentifiers: Object.keys(KREDI_URUN), productType: "inapp" });
    for (const p of products || []) if (KREDI_URUN[p.identifier] && p.priceString) f.kredi[p.identifier] = p.priceString;
  } catch {}
  return (fiyatOnbellek = f);
}

async function sunucuya(yol, govde) {
  const belge = await H.kimlikBelgesi(); if (!belge) throw { kod: "giris_gerek" };
  const r = await fetch(`${CONFIG.API_URL}${yol}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + belge }, body: JSON.stringify(govde) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw { kod: j.kod || "sunucu", mesaj: j.mesaj, durum: r.status };
  return j;
}

/**
 * Abone ol. katman: "gumus" | "altin" | "elmas", plan: "aylik" | "haftalik".
 * onay: cayma hakkı onayı { tarih, surum } (sunucuda abonelik kaydına yazılır).
 * Altın aylıkta deneme teklifi varsa (Play yalnızca hak kazanana sunar) o teklif seçilir.
 */
export async function satinAl(katman, plan = PLAY_PLAN, onay = null) {
  if (!odemeVar()) throw { kod: "odeme_yok" };
  const u = H.kullanici(); if (!u) throw { kod: "giris_gerek" };
  if (iosMu()) {
    const urun = iosUrunu(katman, plan); if (!urun) throw { kod: "urun_yok" };
    await iosHazir();
    const tx = await NP().purchaseProduct({ productIdentifier: urun, quantity: 1, appAccountToken: await hesapUuid(u.uid), autoAcknowledgePurchases: false });
    if (!tx?.jwsRepresentation) throw { kod: tx?.purchaseState === "pending" ? "beklemede" : "iptal" };
    return iosGonder("/api/abonelik/dogrula", tx, onay);
  }
  const urun = playUrunu(katman); if (!urun) throw { kod: "urun_yok" };
  let offerToken;
  try { const t = (await abonelikTeklifleri()).filter(x => x.urun === urun && x.plan === plan);
    offerToken = (t.find(x => x.teklif === DENEME_TEKLIF) || t.find(x => !x.teklif))?.token; } catch {}
  const tx = await NP().purchaseProduct({ productIdentifier: urun, planIdentifier: plan, ...(offerToken ? { offerToken } : {}), productType: "subs", quantity: 1,
    appAccountToken: await hesapKarmasi(u.uid), autoAcknowledgePurchases: false });
  const token = tx?.purchaseToken || tx?.transactionId; if (!token) throw { kod: "iptal" };
  return sunucuya("/api/abonelik/dogrula", { token, onay });
}

/** Okuma kredisi satın al. urun: KREDI_URUN anahtarı. Döner: { kredi (yeni bakiye), eklenen } */
export async function krediAl(urun, onay = null) {
  if (!odemeVar()) throw { kod: "odeme_yok" };
  const u = H.kullanici(); if (!u) throw { kod: "giris_gerek" };
  if (!KREDI_URUN[urun]) throw { kod: "urun_yok" };
  if (iosMu()) {
    await iosHazir();
    const tx = await NP().purchaseProduct({ productIdentifier: urun, quantity: 1, appAccountToken: await hesapUuid(u.uid), autoAcknowledgePurchases: false });
    if (!tx?.jwsRepresentation) throw { kod: tx?.purchaseState === "pending" ? "beklemede" : "iptal" };
    return iosGonder("/api/kredi/dogrula", tx, onay);
  }
  const tx = await NP().purchaseProduct({ productIdentifier: urun, productType: "inapp", quantity: 1,
    appAccountToken: await hesapKarmasi(u.uid), isConsumable: false, autoAcknowledgePurchases: false }); // tüketme sunucuda, kredi yazıldıktan sonra
  const token = tx?.purchaseToken || tx?.transactionId; if (!token) throw { kod: "iptal" };
  return sunucuya("/api/kredi/dogrula", { token, urun, onay });
}

// iOS: işlemi sunucuya gönder; sunucu kaydettiyse ya da kesin olarak reddettiyse (4xx) işlemi kapat.
// Ağ hatası / 5xx'te açık bırakılır, sonra yeniden denenir.
async function iosGonder(yol, tx, onay) {
  try {
    const r = await sunucuya(yol, { kaynak: "ios", jws: tx.jwsRepresentation, ...(onay ? { onay } : {}) });
    await iosKapat(tx); return r;
  } catch (e) {
    if (e?.durum >= 400 && e.durum < 500 && e.kod !== "giris_gerek") await iosKapat(tx);
    throw e;
  }
}
const iosKapat = tx => tx?.transactionId ? NP().finishTransaction({ transactionId: String(tx.transactionId) }).catch(() => {}) : null;
const iosYol = id => IOS_ABONELIK[id] ? "/api/abonelik/dogrula" : KREDI_URUN[id] ? "/api/kredi/dogrula" : null;

// iOS geri yükleme: önce kapanmamış işlemler (yarım kalan satın almalar), sonra etkin abonelikler.
// elle: kullanıcı "Geri yükle"ye bastıysa App Store ile eşitlenir (Apple hesabı şifresi isteyebilir).
async function iosGeriYukle(elle) {
  await iosHazir();
  let son = null;
  if (elle) { try { await NP().restorePurchases(); } catch {} }
  try {
    const { transactions } = await NP().getUnfinishedTransactions();
    for (const tx of transactions || []) { const yol = iosYol(tx.productIdentifier); if (!yol || !tx.jwsRepresentation) continue;
      try { const r = await iosGonder(yol, tx); son = yol.includes("abonelik") ? r : son || r; } catch {} }
  } catch {}
  try {
    const { purchases } = await NP().getPurchases();
    for (const p of purchases || []) { if (!IOS_ABONELIK[p.productIdentifier] || !p.jwsRepresentation || p.isActive === false) continue;
      try { son = await sunucuya("/api/abonelik/dogrula", { kaynak: "ios", jws: p.jwsRepresentation }); } catch {} }
  } catch {}
  return son;
}

// Geri yükle: bu Google hesabındaki etkin Logos aboneliklerini ve krediye çevrilmemiş kredi satın alımlarını oturum açılan Logos hesabına tanımlar
export async function geriYukle(elle = false) {
  if (!odemeVar() || !H.kullanici()) return null;
  if (iosMu()) return iosGeriYukle(elle);
  let son = null;
  try {
    const { purchases } = await NP().getPurchases({ productType: "subs" });
    for (const p of purchases || []) { const t = p.purchaseToken || p.transactionId; if (t && PLAY_URUN[p.productIdentifier]) { try { son = await sunucuya("/api/abonelik/dogrula", { token: t }); } catch {} } }
  } catch {}
  try {
    const { purchases } = await NP().getPurchases({ productType: "inapp" });
    for (const p of purchases || []) { const t = p.purchaseToken || p.transactionId; if (t && KREDI_URUN[p.productIdentifier]) { try { const r = await sunucuya("/api/kredi/dogrula", { token: t, urun: p.productIdentifier }); son = son || r; } catch {} } }
  } catch {}
  return son;
}

export const aboneligiYonet = () => NP()?.manageSubscriptions?.();
