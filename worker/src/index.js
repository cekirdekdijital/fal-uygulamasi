// Sunucu katmanı (Cloudflare Worker)
// - Claude API anahtarını gizli tutar (anahtar uygulamaya hiç gönderilmez)
// - Talimatı (prompt) sunucuda kurar; kullanıcı talimatı değiştiremez
// - Günlük, haftalık ve aylık hakları denetler
// - Hesaplı kullanıcıların Firebase kimlik belgesini doğrular; hakları hesaba (uid) bağlar
// Uç noktalar:  GET /api/hak   POST /api/okuma
import D from "../../data/deste.json";
import { KATMANLAR, OKUMALAR, UCRETLI, katmanId, PLAY_URUN, UCRETSIZ_REKLAMSIZ, HAFTALIK_DERIN, KREDI_URUN, KREDI_BEDEL } from "../../shared/katmanlar.js";
import { analyze, validatePicks, SIGN } from "../../shared/motor.js";
import { buildPrompt } from "../../shared/prompt.js";
import { DILLER, yerelIstem } from "../../shared/diller.js";
import { krizVar } from "../../shared/kriz.js";
// Dil paketleri: yeni dil hazır olduğunda iki satır ekleyin (metin + kart çevirisi) ve DIL_PAKETI'ne yazın.
import EN from "../../i18n/en.json";
import KART_EN from "../../data/kartlar/en.json";
import AR from "../../i18n/ar.json";
import KART_AR from "../../data/kartlar/ar.json";
import DE from "../../i18n/de.json";
import KART_DE from "../../data/kartlar/de.json";
import RU from "../../i18n/ru.json";
import KART_RU from "../../data/kartlar/ru.json";
const DIL_PAKETI = { en: [EN, KART_EN], ar: [AR, KART_AR], de: [DE, KART_DE], ru: [RU, KART_RU] };

const json = (obj, status, cors) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...cors } });

function corsHeaders(req, env) {
  const origin = req.headers.get("origin") || "";
  const izinli = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const ok = izinli.includes("*") || izinli.includes(origin);
  return ok ? { "access-control-allow-origin": origin || "*", "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS", "access-control-allow-headers": "content-type,authorization,x-logos-kod", "access-control-expose-headers": "x-mod,x-gun-kalan,x-hafta-kalan,x-kredi", vary: "origin" } : {};
}

// İstanbul saatine göre gün / ISO hafta / ay anahtarı
function zaman(d = new Date()) {
  const t = new Date(d.getTime() + 3 * 3600e3);
  const gun = t.toISOString().slice(0, 10), ay = gun.slice(0, 7);
  const th = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
  th.setUTCDate(th.getUTCDate() - ((th.getUTCDay() + 6) % 7) + 3);
  const y1 = new Date(Date.UTC(th.getUTCFullYear(), 0, 4));
  const w = 1 + Math.round(((th - y1) / 864e5 - 3 + ((y1.getUTCDay() + 6) % 7)) / 7);
  return { gun, hafta: `${th.getUTCFullYear()}-H${String(w).padStart(2, "0")}`, ay };
}

/* ---------- Firebase kimlik doğrulama ----------
   Uygulama, giriş yapmış kullanıcı için "authorization: Bearer <kimlik belgesi>" gönderir.
   Belge Google'ın açık anahtarlarıyla (RS256) doğrulanır. Gerekli ayar: FIREBASE_PROJECT_ID (wrangler.toml [vars]). */
const JWK_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
let JWK = { t: 0, keys: [] };
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), c => c.charCodeAt(0));
async function anahtarlar(yenile) {
  if (!yenile && JWK.keys.length && Date.now() - JWK.t < 3600e3) return JWK.keys;
  const r = await fetch(JWK_URL); if (!r.ok) return JWK.keys;
  JWK = { t: Date.now(), keys: (await r.json()).keys || [] }; return JWK.keys;
}
async function kimlikDogrula(req, env) {
  const h = req.headers.get("authorization") || ""; if (!h.startsWith("Bearer ") || !env.FIREBASE_PROJECT_ID) return null;
  const [h64, p64, s64] = h.slice(7).trim().split("."); if (!s64) return null;
  try {
    const bas = JSON.parse(new TextDecoder().decode(b64u(h64))), y = JSON.parse(new TextDecoder().decode(b64u(p64)));
    if (bas.alg !== "RS256") return null;
    let jwk = (await anahtarlar()).find(k => k.kid === bas.kid) || (await anahtarlar(true)).find(k => k.kid === bas.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(s64), new TextEncoder().encode(`${h64}.${p64}`));
    const now = Math.floor(Date.now() / 1000), pid = env.FIREBASE_PROJECT_ID;
    if (!ok || y.aud !== pid || y.iss !== `https://securetoken.google.com/${pid}` || !y.sub || y.exp < now - 60 || y.iat > now + 300) return null;
    return { uid: y.sub, eposta: y.email || "", dogrulandi: !!y.email_verified };
  } catch { return null; }
}

/* ---------- Plan ----------
   Kodlar büyük/küçük harf ve boşluk duyarsızdır (telefon klavyesi ilk harfi büyütse de çalışır).
   1) Tam erişim kodu: TAM_ERISIM_KODU gizli değeri. Elmas + sınırsıza yakın kullanım (güvenlik için günde TAM_GUNLUK okuma).
   2) Hesaba bağlı abonelik: KV "abone:<uid>" = {"katman":"altin","bitis":"2026-12-31T00:00:00Z"}
   3) Hediye koduyla cihaza tanımlı plan: KV "abone_c:<cihaz>" (aynı biçim)
   4) Test kodları: PREMIUM_KODLARI = "kod1:gumus,kod2:altin,kod3:elmas"
   5) Hediye kodu ilk kez girildiğinde: KV "hediye:<KOD>" = {katman, gun, adet, kullanan:[...]} → 2. veya 3. kayıt yazılır. */
const kodNorm = s => String(s || "").trim().replace(/\s+/g, "").toUpperCase();
// Google Play inceleme kodu (INCELEME_KODU): incelemeciler Türkiye dışından bağlanabilir; bu kod ülke sınırını açar ve Elmas verir.
const incelemeMi = (env, k) => !!(k && env.INCELEME_KODU && kodNorm(k) === kodNorm(env.INCELEME_KODU));
/* ---------- Google Play abonelik doğrulama ----------
   Gizli değer PLAY_SERVICE_ACCOUNT: Google Cloud hizmet hesabının JSON anahtarı (Play Console'da "Finansal verileri görüntüleme" ve
   "Siparişleri ve abonelikleri yönetme" izni verilmiş olmalı). Sunucu bununla Google Play Developer API'ye bağlanır. */
const PAKET = "com.cekirdekdijital.logos";
const playVar = env => !!env.PLAY_SERVICE_ACCOUNT || env.GCP_KIMLIK === "1";
const b64url = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlStr = s => b64url(new TextEncoder().encode(s));
let playErisimOnbellek = null;
async function playErisim(env) {
  if (playErisimOnbellek && playErisimOnbellek.bitis > Date.now() + 60e3) return playErisimOnbellek.token;
  // Google Cloud Run: anahtar dosyası yerine çalışan hizmet hesabının kimliği (meta veri sunucusu) kullanılır
  if (!env.PLAY_SERVICE_ACCOUNT && env.GCP_KIMLIK === "1") {
    const r = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/androidpublisher", { headers: { "Metadata-Flavor": "Google" } });
    const j = await r.json(); if (!j.access_token) throw new Error("Google erişim belgesi alınamadı (meta veri): " + r.status);
    playErisimOnbellek = { token: j.access_token, bitis: Date.now() + (j.expires_in || 3600) * 1000 }; return j.access_token;
  }
  if (!env.PLAY_SERVICE_ACCOUNT) throw new Error("PLAY_SERVICE_ACCOUNT tanımlı değil");
  const sa = JSON.parse(env.PLAY_SERVICE_ACCOUNT); const simdi = Math.floor(Date.now() / 1000);
  const govde = `${b64urlStr(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64urlStr(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: simdi, exp: simdi + 3600 }))}`;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const anahtar = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const imza = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", anahtar, new TextEncoder().encode(govde));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${govde}.${b64url(imza)}` });
  const j = await r.json(); if (!j.access_token) throw new Error("Google erişim belgesi alınamadı: " + (j.error || r.status));
  playErisimOnbellek = { token: j.access_token, bitis: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}
async function playAbonelik(env, token) {
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PAKET}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`, { headers: { authorization: "Bearer " + await playErisim(env) } });
  if (!r.ok) throw new Error("Play abonelik sorgusu: " + r.status); return r.json();
}
async function playOnayla(env, urun, token) {
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PAKET}/purchases/subscriptions/${urun}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: "POST", headers: { authorization: "Bearer " + await playErisim(env), "content-type": "application/json" }, body: "{}" });
  return r.ok;
}
// Tek seferlik ürün (okuma kredisi) sorgusu ve tüketme (tüketilince aynı paket yeniden satın alınabilir)
async function playUrun(env, urun, token) {
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PAKET}/purchases/products/${urun}/tokens/${encodeURIComponent(token)}`, { headers: { authorization: "Bearer " + await playErisim(env) } });
  if (!r.ok) throw new Error("Play ürün sorgusu: " + r.status); return r.json();
}
async function playTuket(env, urun, token) {
  const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PAKET}/purchases/products/${urun}/tokens/${encodeURIComponent(token)}:consume`, { method: "POST", headers: { authorization: "Bearer " + await playErisim(env) } });
  return r.ok;
}
// Kullanıcı kimliğinin karması: satın almaya "obfuscatedAccountId" olarak eklenir; başka hesabın satın almasını kullanmayı önler
const hesapKarmasi = async uid => { const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("logos:" + uid)); return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 64); };
const GECERLI_DURUM = ["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"];
// Play yanıtından plan kaydı: { katman, bitis, urun, durum } ya da hata kodu
function playKaydi(v) {
  const kalem = (v.lineItems || []).filter(l => PLAY_URUN[l.productId]).sort((a, b) => Date.parse(b.expiryTime) - Date.parse(a.expiryTime))[0];
  if (!kalem) return { hata: "urun_yok" };
  const plan = kalem.offerDetails?.basePlanId === "haftalik" ? "haftalik" : "aylik"; // haftalık temel planda Derin sınırı haftalık sayılır
  return { katman: PLAY_URUN[kalem.productId], urun: kalem.productId, plan, teklif: kalem.offerDetails?.offerId || "", bitis: kalem.expiryTime, durum: v.subscriptionState, gecerli: GECERLI_DURUM.includes(v.subscriptionState) && Date.parse(kalem.expiryTime) > Date.now() };
}
// Süresi dolan Play aboneliği saatte en çok bir kez Google'dan yeniden sorgulanır (yenilenmiş olabilir)
async function playYenile(env, anahtar, a) {
  if (!a || a.kaynak !== "play" || !a.token || !playVar(env)) return a;
  if (a.kontrol && Date.now() - Date.parse(a.kontrol) < 3600e3) return a;
  try { const k = playKaydi(await playAbonelik(env, a.token)); if (k.hata) return a;
    const yeni = { ...a, katman: k.katman, urun: k.urun, plan: k.plan, bitis: k.bitis, durum: k.durum, kontrol: new Date().toISOString() };
    await env.HAK.put(anahtar, JSON.stringify(yeni)); return yeni; }
  catch { return a; }
}

const aktifAbone = a => a && KATMANLAR[katmanId(a.katman)] && (!a.bitis || new Date(a.bitis) > new Date());
async function katmanBul(env, kod, kim, cihaz) {
  const k = kodNorm(kod);
  if (k && env.TAM_ERISIM_KODU && k === kodNorm(env.TAM_ERISIM_KODU)) return { katman: "elmas", sinirsiz: true };
  if (incelemeMi(env, k)) return { katman: "elmas", sinirsiz: true, sayac: "inc" };
  const aboneKey = kim ? `abone:${kim.uid}` : cihaz ? `abone_c:${cihaz}` : null;
  if (aboneKey) { let a = await env.HAK.get(aboneKey, "json");
    if (a?.kaynak === "play" && !aktifAbone(a)) a = await playYenile(env, aboneKey, a);
    if (aktifAbone(a)) return { katman: katmanId(a.katman), bitis: a.bitis || null, play: a.kaynak === "play" || undefined, plan: a.plan === "haftalik" ? "haftalik" : "aylik" }; }
  // Hesapsızken cihaza tanımlanan plan (hediye kodu), kullanıcı giriş yapınca hesaba taşınır
  if (kim && cihaz) { const c = await env.HAK.get(`abone_c:${cihaz}`, "json");
    if (aktifAbone(c)) { const ttl = Math.max(120, Math.ceil((new Date(c.bitis || Date.now() + 864e5) - Date.now()) / 1000) + 86400);
      await env.HAK.put(aboneKey, JSON.stringify({ ...c, tasindi: new Date().toISOString() }), { expirationTtl: ttl }); await env.HAK.delete(`abone_c:${cihaz}`);
      return { katman: katmanId(c.katman), bitis: c.bitis || null }; } }
  if (k) for (const p of (env.PREMIUM_KODLARI || "").split(",")) { const [x, t] = p.split(":").map(s => s?.trim()); if (x && kodNorm(x) === k) return { katman: katmanId(t) }; }
  if (k && aboneKey) {
    const hk = `hediye:${k}`; const g = await env.HAK.get(hk, "json");
    if (g && KATMANLAR[katmanId(g.katman)]) {
      const sahip = kim ? "u:" + kim.uid : "c:" + cihaz; g.kullanan = g.kullanan || [];
      if (!g.kullanan.includes(sahip) && g.kullanan.length < (g.adet || 1)) {
        const bitis = new Date(Date.now() + (g.gun || 30) * 864e5).toISOString();
        await env.HAK.put(aboneKey, JSON.stringify({ katman: katmanId(g.katman), bitis, kaynak: "hediye:" + k }), { expirationTtl: Math.ceil((g.gun || 30) * 86400 + 86400) });
        g.kullanan.push(sahip); g.son = new Date().toISOString(); await env.HAK.put(hk, JSON.stringify(g));
        return { katman: katmanId(g.katman), bitis, hediye: true };
      }
    }
  }
  return { katman: "ucretsiz" };
}
// Tam erişim kodunun ayrı sayacı ve sınırları (kod sızarsa harcamayı sınırlamak için)
const tamSinir = env => { const g = +env.TAM_GUNLUK || 40; return { ...KATMANLAR.elmas, gunluk: g, haftalik: g * 7, derinAylik: g * 31 }; };
const HEDIYE_HARF = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // karışan harfler (0/O, 1/I) yok
function hediyeKodu() { const r = crypto.getRandomValues(new Uint8Array(8)); const h = [...r].map(x => HEDIYE_HARF[x % HEDIYE_HARF.length]).join(""); return `LOGOS-${h.slice(0, 4)}-${h.slice(4)}`; }

async function sayaclar(env, sahip) {
  const z = zaman(); const key = `h:${sahip}`;
  const s = (await env.HAK.get(key, "json")) || {};
  return { z, key, gun: s.gun === z.gun ? s.gn || 0 : 0, hafta: s.hafta === z.hafta ? s.hn || 0 : 0, ay: s.ay === z.ay ? s.dn || 0 : 0,
    dh: s.hafta === z.hafta ? s.dw || 0 : 0, // dh: bu haftaki Derin Okuma (haftalık planlar için)
    eg: s.gun === z.gun ? s.eg || 0 : 0, eh: s.hafta === z.hafta ? s.eh || 0 : 0 }; // eg/eh: reklamla kazanılan ek okumalar
}
// plan: "aylik" | "haftalik" (haftalık planda Derin sınırı HAFTALIK_DERIN, bu haftanın sayacıyla)
function kalanlar(katman, c, kOzel, plan) {
  const k = kOzel || KATMANLAR[katman]; const hafta = plan === "haftalik" && !kOzel && HAFTALIK_DERIN[katman] !== undefined;
  const derinSinir = hafta ? HAFTALIK_DERIN[katman] : k.derinAylik, derinSay = hafta ? c.dh : c.ay;
  return { katman, plan: hafta ? "haftalik" : "aylik", gunluk: k.gunluk, haftalik: k.haftalik, derinAylik: derinSinir, derinDonem: hafta ? "hafta" : "ay",
    gunKalan: Math.max(0, k.gunluk - c.gun), haftaKalan: Math.max(0, k.haftalik - c.hafta), derinKalan: Math.max(0, derinSinir - derinSay) };
}
/* ---------- Okuma kredileri ----------
   KV "kredi:<uid>" = { bakiye, alimlar: [{ urun, adet, siparis, tarih }] } (süresiz; hesap silinince silinir).
   Kredi yalnızca plan hakları bittiğinde ve istenirse kullanılır: Tam Okuma 1, Derin Okuma 2 kredi. */
const krediKey = uid => `kredi:${uid}`;
async function krediOku(env, uid) { return (await env.HAK.get(krediKey(uid), "json")) || { bakiye: 0, alimlar: [] }; }
async function krediEkle(env, uid, n, alim) {
  const k = await krediOku(env, uid); k.bakiye = Math.max(0, (k.bakiye || 0) + n);
  if (alim) k.alimlar = [...(k.alimlar || []), alim].slice(-100);
  await env.HAK.put(krediKey(uid), JSON.stringify(k)); return k.bakiye;
}

/* ---------- Ödüllü reklam (AdMob, yalnız Android, yalnız Ücretsiz plan) ----------
   Ücretsiz plandaki her okumadan önce uygulama ödüllü reklam gösterir (reklam yüklenemezse okuma yine açılır).
   Ücretsiz hak bitince reklam izleyerek günde en çok REKLAM_EK_GUN, haftada en çok REKLAM_EK_HAFTA ek kısa okuma açılır.
   Ödül, AdMob'un sunucuya imzalı bildirimiyle (SSV) verilir: /api/reklam/odul. Ayar: REKLAM_AKTIF = "1". */
const REKLAM_EK_GUN = 2, REKLAM_EK_HAFTA = 10;
const reklamAktif = env => env.REKLAM_AKTIF === "1";
const krediAnahtari = sahip => `rk:${sahip}`;
async function reklamKredisi(env, sahip) { return +(await env.HAK.get(krediAnahtari(sahip))) || 0; }
let admobAnahtarlari = null;
async function admobAnahtari(keyId) {
  if (!admobAnahtarlari || admobAnahtarlari.t < Date.now() - 6 * 3600e3) {
    const j = await (await fetch("https://www.gstatic.com/admob/reward/verifier-keys.json")).json();
    admobAnahtarlari = { t: Date.now(), k: Object.fromEntries((j.keys || []).map(k => [String(k.keyId), k.base64])) };
  }
  const b = admobAnahtarlari.k[String(keyId)]; if (!b) return null;
  return crypto.subtle.importKey("spki", Uint8Array.from(atob(b), c => c.charCodeAt(0)), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}
// DER biçimli ECDSA imzasını WebCrypto'nun beklediği 64 baytlık r||s biçimine çevirir
function derdenHam(der) {
  let i = 2; if (der[1] & 0x80) i += der[1] & 0x7f;
  const oku = () => { i++; const n = der[i++]; let v = der.slice(i, i + n); i += n; while (v.length > 32 && v[0] === 0) v = v.slice(1); const o = new Uint8Array(32); o.set(v, 32 - v.length); return o; };
  const r = oku(), s = oku(); const h = new Uint8Array(64); h.set(r, 0); h.set(s, 32); return h;
}
async function admobDogrula(sorgu) {
  const i = sorgu.indexOf("&signature="); if (i < 0) return false;
  const mesaj = sorgu.slice(0, i); const p = new URLSearchParams(sorgu);
  const anahtar = await admobAnahtari(p.get("key_id")); if (!anahtar) return false;
  const imza = Uint8Array.from(atob(p.get("signature").replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(p.get("signature").length / 4) * 4, "=")), c => c.charCodeAt(0));
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, anahtar, derdenHam(imza), new TextEncoder().encode(mesaj));
}

/* ---------- Profil doğrulama ---------- */
const BURCLAR = ["Koç", "Boğa", "İkizler", "Yengeç", "Aslan", "Başak", "Terazi", "Akrep", "Yay", "Oğlak", "Kova", "Balık"];
const kisalt = (s, n) => String(s ?? "").slice(0, n);
function profilTemizle(p) {
  if (!p || typeof p !== "object" || !/^\d{4}-\d{2}-\d{2}$/.test(p.dt || "") || !BURCLAR.includes(p.burc)) return null;
  const burc = x => BURCLAR.includes(x) ? x : "";
  const o = p.onay && typeof p.onay === "object" ? { tarih: kisalt(p.onay.tarih, 30), surum: kisalt(p.onay.surum, 8), dil: kisalt(p.onay.dil, 5), kosullar: !!p.onay.kosullar, aktarim: !!p.onay.aktarim, yas18: !!p.onay.yas18 } : null;
  const pz = p.pazarlama && typeof p.pazarlama === "object" ? { onay: !!p.pazarlama.onay, tarih: kisalt(p.pazarlama.tarih, 30), surum: kisalt(p.pazarlama.surum, 8) } : { onay: false };
  const rk = p.reklam && typeof p.reklam === "object" ? { onay: !!p.reklam.onay, tarih: kisalt(p.reklam.tarih, 30), surum: kisalt(p.reklam.surum, 8) } : { onay: false };
  return { ad: kisalt(p.ad, 30), dt: p.dt, saat: /^\d{1,2}:\d{2}$/.test(p.saat || "") ? p.saat : "", il: kisalt(p.il, 30), burc: p.burc, ay: burc(p.ay), yk: burc(p.yk),
    ykElle: !!p.ykElle, niyet: kisalt(p.niyet, 16), onay: o, pazarlama: pz, reklam: rk };
}

/* ---------- Bölge ----------
   Hizmet yalnızca IZINLI_ULKELER (wrangler.toml, ör. "TR") listesindeki ülkelerden kullanılabilir.
   Ülke bilgisi Cloudflare'in IP'den belirlediği ülke kodudur. */
const ulkeBul = req => String(req.cf?.country || req.headers.get("cf-ipcountry") || "XX").toUpperCase();
const izinliMi = (env, u) => (env.IZINLI_ULKELER || "TR").split(",").map(x => x.trim().toUpperCase()).filter(Boolean).some(x => x === "*" || x === u);
// Yönetici anahtarı yalnızca "x-logos-yonetici" başlığıyla kabul edilir (adres satırındaki değerler sunucu kayıtlarına düşer)
const yonetici = (env, req) => { const a = env.ADMIN_ANAHTARI || "", b = req.headers.get("x-logos-yonetici") || "";
  if (!a || a.length !== b.length) return false; let f = 0; for (let i = 0; i < a.length; i++) f |= a.charCodeAt(i) ^ b.charCodeAt(i); return f === 0; };
async function sha(s) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 24); }
/* ---------- Anonim kullanım istatistiği ----------
   Cihaz kimliği tek yönlü özetlenir; hesap, e-posta veya IP ile eşleştirilmez. Yalnızca sayım içindir.
   ist:c:<p>:<özet> = { ilk, son } (400 gün) · ist:g:<gün>:<p>:<y|e>:<özet> = "1" (60 gün; y: o gün ilk kez görülen cihaz)
   p: a = Android uygulaması, w = tarayıcı (app.logosmyths.com), d = diğer */
const platformBul = req => { const o = req.headers.get("origin") || ""; return o === "https://localhost" || o.startsWith("capacitor://") ? "a" : /^https:\/\/(app\.logosmyths\.com|cekirdekdijital\.github\.io)$/.test(o) ? "w" : "d"; };
async function istKaydet(env, req, cihaz) {
  try {
    const p = platformBul(req), h = await sha("ist|" + cihaz), gun = zaman().gun, k = `ist:c:${p}:${h}`;
    const c = await env.HAK.get(k, "json"); if (c && c.son === gun) return;
    await env.HAK.put(k, JSON.stringify({ ilk: c?.ilk || gun, son: gun }), { expirationTtl: 60 * 60 * 24 * 400 });
    await env.HAK.put(`ist:g:${gun}:${p}:${c ? "e" : "y"}:${h}`, "1", { expirationTtl: 60 * 60 * 24 * 60 });
  } catch (e) { console.log("ist", e?.message || e); }
}
async function anahtarSay(env, prefix, fn) { let cursor; do { const l = await env.HAK.list({ prefix, cursor }); for (const k of l.keys) fn(k.name); cursor = l.list_complete ? null : l.cursor; } while (cursor); }
async function istatistik(env, gunSay) {
  const PL = { a: "android", w: "tarayici", d: "diger" };
  const toplam = { android: 0, tarayici: 0, diger: 0 };
  await anahtarSay(env, "ist:c:", n => { const p = PL[n.split(":")[2]] || "diger"; toplam[p]++; });
  const bugun = zaman().gun, sinir = new Date(Date.parse(bugun) - (gunSay - 1) * 864e5).toISOString().slice(0, 10);
  const yedi = new Date(Date.parse(bugun) - 6 * 864e5).toISOString().slice(0, 10), otuz = new Date(Date.parse(bugun) - 29 * 864e5).toISOString().slice(0, 10);
  const gunluk = {}, h7 = new Set(), h30 = new Set();
  await anahtarSay(env, "ist:g:", n => { const [, , g, p, y, h] = n.split(":"); if (g < sinir && g < otuz) return;
    if (g >= yedi) h7.add(p + h); if (g >= otuz) h30.add(p + h); if (g < sinir) return;
    const d = gunluk[g] || (gunluk[g] = { aktif: 0, yeni: 0, android: 0, tarayici: 0, diger: 0 }); d.aktif++; if (y === "y") d.yeni++; d[PL[p] || "diger"]++; });
  let okuyanCihaz = 0, okuyanHesap = 0; await anahtarSay(env, "h:", n => { if (n.startsWith("h:u:")) okuyanHesap++; else if (n !== "h:tam") okuyanCihaz++; });
  return { tarih: bugun, tekilCihaz: { toplam: toplam.android + toplam.tarayici + toplam.diger, ...toplam }, aktif: { bugun: gunluk[bugun]?.aktif || 0, son7gun: h7.size, son30gun: h30.size },
    okumaYapan: { cihaz: okuyanCihaz, hesap: okuyanHesap, not: "Sayım başlangıcından önceki dönemi de kapsar (okuma sayacı olan cihaz/hesap)." },
    gunluk: Object.keys(gunluk).sort().reverse().map(g => ({ gun: g, ...gunluk[g] })) };
}
// IP başına günlük basit sınır (bekleme listesi ve bildirim için)
async function ipSinir(env, req, tur, en) {
  const k = `s:${tur}:${req.headers.get("cf-connecting-ip") || "?"}:${zaman().gun}`; const n = +(await env.HAK.get(k)) || 0;
  if (n >= en) return false; await env.HAK.put(k, String(n + 1), { expirationTtl: 60 * 60 * 26 }); return true;
}

export default {
  async fetch(req, env) {
    try { return await isle(req, env); }
    catch (e) { console.log("hata", e?.stack || e); return json({ kod: "sunucu", mesaj: "Sunucuda beklenmeyen bir hata oluştu." }, 500, corsHeaders(req, env)); }
  },
};

async function isle(req, env) {
  {
    const cors = corsHeaders(req, env); const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!cors["access-control-allow-origin"] && req.headers.get("origin")) return json({ kod: "izin_yok", mesaj: "Bu adresten erişime izin verilmiyor." }, 403, {});

    const ulke = ulkeBul(req), izinli = izinliMi(env, ulke) || incelemeMi(env, req.headers.get("x-logos-kod") || url.searchParams.get("kod"));

    if (url.pathname === "/api/bolge" && req.method === "GET") return json({ ulke, izinli }, 200, cors);

    // Bekleme listesi: Türkiye dışı (uygulama) ve yayın öncesi (logosmyths.com, kaynak "site"). E-posta, ülke, dil, açık rıza; kampanya = ticari ileti onayı (isteğe bağlı)
    if (url.pathname === "/api/bekleme" && req.method === "POST") {
      let b; try { b = await req.json(); } catch { return json({ kod: "istek" }, 400, cors); }
      const eposta = String(b.eposta || "").trim().toLowerCase().slice(0, 120);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(eposta) || b.onay !== true) return json({ kod: "istek" }, 400, cors);
      if (!(await ipSinir(env, req, "b", 5))) return json({ kod: "cok_istek" }, 429, cors);
      await env.HAK.put(`b:${ulke}:${await sha(eposta)}`, JSON.stringify({ eposta, ulke, dil: String(b.dil || "").slice(0, 5), tarih: new Date().toISOString(), onaySurum: String(b.onaySurum || "1").slice(0, 8), kaynak: String(b.kaynak || "uygulama").slice(0, 10), kampanya: b.kampanya === true }), { expirationTtl: 60 * 60 * 24 * 730 });
      return json({ tamam: true }, 200, cors);
    }

    // Yönetici: hediye kodu üret. Örnek: /api/yonetim/hediye?katman=elmas&gun=30&adet=1&say=1
    //   katman: gumus | altin | elmas · gun: planın süresi (gün) · adet: bir kodu kaç kişi kullanabilir · say: kaç farklı kod
    if (url.pathname === "/api/yonetim/hediye" && req.method === "GET") {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      const katman = katmanId(url.searchParams.get("katman") || "elmas");
      if (katman === "ucretsiz") return json({ kod: "istek", mesaj: "katman gumus, altin veya elmas olmalı" }, 400, cors);
      const gun = Math.min(366, Math.max(1, +url.searchParams.get("gun") || 30));
      const adet = Math.min(1000, Math.max(1, +url.searchParams.get("adet") || 1));
      const say = Math.min(50, Math.max(1, +url.searchParams.get("say") || 1));
      const not = String(url.searchParams.get("not") || "").slice(0, 80);
      const kodlar = [];
      for (let i = 0; i < say; i++) { const kd = hediyeKodu(); kodlar.push(kd);
        await env.HAK.put(`hediye:${kd}`, JSON.stringify({ katman, gun, adet, kullanan: [], not, olusturma: new Date().toISOString() }), { expirationTtl: 60 * 60 * 24 * 365 }); }
      return json({ kodlar, katman, gun, adet, gecerlilik: "Kullanılmayan kod 1 yıl sonra silinir." }, 200, cors);
    }

    // Yönetici: bekleme listesi dökümü (lansman e-postası için). Örnek: /api/yonetim/bekleme?ulke=TR
    if (url.pathname === "/api/yonetim/bekleme" && req.method === "GET") {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      const u = (url.searchParams.get("ulke") || "").toUpperCase().replace(/[^A-Z]/g, "");
      const liste = []; let cursor; do { const l = await env.HAK.list({ prefix: u ? `b:${u}:` : "b:", cursor }); for (const k of l.keys) liste.push(await env.HAK.get(k.name, "json")); cursor = l.list_complete ? null : l.cursor; } while (cursor);
      return json({ adet: liste.length, kampanyaOnayli: liste.filter(x => x && x.kampanya).length, liste }, 200, cors);
    }

    // Yönetici: bekleme listesinden kayıt silme (KVKK md. 7). Örnek: /api/yonetim/bekleme/sil?ulke=TR&eposta=ad@ornek.com
    if (url.pathname === "/api/yonetim/bekleme/sil" && (req.method === "POST" || req.method === "GET")) {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      const u = (url.searchParams.get("ulke") || "TR").toUpperCase().replace(/[^A-Z]/g, "");
      const eposta = String(url.searchParams.get("eposta") || "").trim().toLowerCase();
      const k = eposta ? `b:${u}:${await sha(eposta)}` : String(url.searchParams.get("kayit") || "");
      if (!k.startsWith(`b:${u}:`)) return json({ kod: "istek" }, 400, cors);
      const vardi = !!(await env.HAK.get(k)); if (vardi) await env.HAK.delete(k);
      return json({ tamam: true, silindi: vardi }, 200, cors);
    }

    // Yönetici: tüm kayıtların dökümü (sunucu taşıma ve yedek için). Örnek: /api/yonetim/disari?cursor=...
    if (url.pathname === "/api/yonetim/disari" && req.method === "GET") {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      const l = await env.HAK.list({ limit: 200, cursor: url.searchParams.get("cursor") || undefined });
      const kayitlar = []; for (const k of l.keys) { const v = await env.HAK.get(k.name); if (v !== null) kayitlar.push({ k: k.name, v, son: k.expiration || null }); }
      return json({ kayitlar, cursor: l.list_complete ? null : l.cursor, bitti: !!l.list_complete }, 200, cors);
    }

    // Yönetici: anonim kullanım istatistiği. Örnek: curl -H "x-logos-yonetici: ..." /api/yonetim/istatistik?gun=14
    if (url.pathname === "/api/yonetim/istatistik" && req.method === "GET") {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      return json(await istatistik(env, Math.min(60, Math.max(1, +url.searchParams.get("gun") || 14))), 200, cors);
    }

    // Yönetici: kampanya e-postası izni veren kullanıcılar (İYS kaydı ve gönderim için)
    if (url.pathname === "/api/yonetim/pazarlama" && req.method === "GET") {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      const liste = []; let cursor; do { const l = await env.HAK.list({ prefix: "pz:", cursor }); for (const k of l.keys) liste.push(await env.HAK.get(k.name, "json")); cursor = l.list_complete ? null : l.cursor; } while (cursor);
      return json({ adet: liste.length, liste }, 200, cors);
    }

    // Yönetici: bekleme listesi özeti ve içerik bildirimleri (ADMIN_ANAHTARI gizli değeriyle)
    if (url.pathname === "/api/yonetim" && req.method === "GET") {
      if (!yonetici(env, req)) return json({ kod: "izin_yok" }, 403, cors);
      const say = {}; let cursor; do { const l = await env.HAK.list({ prefix: "b:", cursor }); for (const k of l.keys) { const u = k.name.split(":")[1]; say[u] = (say[u] || 0) + 1; } cursor = l.list_complete ? null : l.cursor; } while (cursor);
      const r = await env.HAK.list({ prefix: "r:", limit: 50 });
      const bildirimler = await Promise.all(r.keys.map(async k => ({ id: k.name, ...(await env.HAK.get(k.name, "json")) })));
      const hl = await env.HAK.list({ prefix: "hediye:", limit: 100 });
      const hediyeler = await Promise.all(hl.keys.map(async k => { const g = await env.HAK.get(k.name, "json") || {}; return { kod: k.name.slice(7), katman: g.katman, gun: g.gun, adet: g.adet, kullanilan: (g.kullanan || []).length, not: g.not || "" }; }));
      const ayar = { tamErisimKoduTanimli: !!env.TAM_ERISIM_KODU, testKoduSayisi: (env.PREMIUM_KODLARI || "").split(",").filter(x => x.includes(":")).length, yapayZekaAnahtariTanimli: !!env.ANTHROPIC_API_KEY };
      return json({ ayar, bekleme: say, bildirimler, hediyeler }, 200, cors);
    }



    /* ---------- Ödüllü reklam ---------- */
    // Reklamı göstermeden önce: tek kullanımlık numara alınır; AdMob bunu ödül bildiriminde (custom_data) geri gönderir
    if (url.pathname === "/api/reklam/baslat" && req.method === "POST") {
      let b; try { b = await req.json(); } catch { b = {}; }
      const cihaz = String(b.cihaz || "").slice(0, 64); if (!cihaz) return json({ kod: "istek" }, 400, cors);
      const kim = await kimlikDogrula(req, env);
      const numara = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, "0")).join("");
      await env.HAK.put(`rkn:${numara}`, kim ? "u:" + kim.uid : cihaz, { expirationTtl: 3600 });
      return json({ numara }, 200, cors);
    }
    // AdMob sunucu taraflı doğrulama (SSV) bildirimi: imza doğrulanır, numaranın sahibine 1 reklam kredisi yazılır
    if (url.pathname === "/api/reklam/odul" && req.method === "GET") {
      const sorgu = url.search.slice(1);
      if (!url.searchParams.get("signature")) return new Response("ok", { status: 200 }); // AdMob'un adres doğrulama isteği
      let gecerli = false; try { gecerli = await admobDogrula(sorgu); } catch (e) { console.log("ssv", e?.message); }
      if (!gecerli) return new Response("imza", { status: 400 });
      const islem = url.searchParams.get("transaction_id") || ""; const numara = url.searchParams.get("custom_data") || "";
      if (islem && await env.HAK.get(`rkt:${islem}`)) return new Response("ok", { status: 200 });
      const sahip = numara ? await env.HAK.get(`rkn:${numara}`) : null;
      if (sahip) { await env.HAK.put(krediAnahtari(sahip), String(Math.min(3, (await reklamKredisi(env, sahip)) + 1)), { expirationTtl: 3600 }); await env.HAK.delete(`rkn:${numara}`); }
      if (islem) await env.HAK.put(`rkt:${islem}`, "1", { expirationTtl: 86400 * 2 });
      return new Response("ok", { status: 200 });
    }

    /* ---------- Google Play aboneliği: satın alma belgesini doğrula, hesaba tanımla, onayla ---------- */
    if (url.pathname === "/api/abonelik/dogrula" && req.method === "POST") {
      const kim = await kimlikDogrula(req, env); if (!kim) return json({ kod: "giris_gerek" }, 401, cors);
      let b; try { b = await req.json(); } catch { return json({ kod: "istek" }, 400, cors); }
      const token = String(b.token || "").slice(0, 600); if (!token) return json({ kod: "istek" }, 400, cors);
      if (!playVar(env)) return json({ kod: "ayar_yok" }, 503, cors);
      let v; try { v = await playAbonelik(env, token); } catch (e) { return json({ kod: "play_hata", mesaj: String(e.message || e).slice(0, 120) }, 502, cors); }
      const k = playKaydi(v); if (k.hata) return json({ kod: k.hata }, 400, cors);
      const hesapId = v.externalAccountIdentifiers?.obfuscatedExternalAccountId;
      if (hesapId && hesapId !== await hesapKarmasi(kim.uid)) return json({ kod: "baska_hesap" }, 403, cors);
      // Aynı satın alma belgesi yalnızca bir hesaba tanımlanır
      const tk = "play:" + (await hesapKarmasi("t:" + (v.linkedPurchaseToken || token))).slice(0, 40);
      const sahip = await env.HAK.get(tk); if (sahip && sahip !== kim.uid) return json({ kod: "baska_hesap" }, 403, cors);
      if (!k.gecerli) return json({ kod: "suresi_dolmus", durum: k.durum }, 400, cors);
      await env.HAK.put(tk, kim.uid);
      const onay = b.onay && typeof b.onay === "object" ? { tarih: String(b.onay.tarih || "").slice(0, 30), surum: String(b.onay.surum || "").slice(0, 8) } : null; // cayma hakkı onayı (MSY md. 15/1-ğ)
      await env.HAK.put(`abone:${kim.uid}`, JSON.stringify({ katman: k.katman, bitis: k.bitis, kaynak: "play", urun: k.urun, plan: k.plan, teklif: k.teklif, token, durum: k.durum, kontrol: new Date().toISOString(), ...(onay ? { caymaOnay: onay } : {}) }));
      if (v.acknowledgementState !== "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED") await playOnayla(env, k.urun, token).catch(() => {});
      return json({ tamam: true, katman: k.katman, bitis: k.bitis, plan: k.plan }, 200, cors);
    }

    /* ---------- Okuma kredisi: tek seferlik satın almayı doğrula, krediyi hesaba yaz, satın almayı tüket ---------- */
    if (url.pathname === "/api/kredi/dogrula" && req.method === "POST") {
      const kim = await kimlikDogrula(req, env); if (!kim) return json({ kod: "giris_gerek" }, 401, cors);
      let b; try { b = await req.json(); } catch { return json({ kod: "istek" }, 400, cors); }
      const token = String(b.token || "").slice(0, 600), urun = String(b.urun || "");
      if (!token || !KREDI_URUN[urun]) return json({ kod: "istek" }, 400, cors);
      if (!playVar(env)) return json({ kod: "ayar_yok" }, 503, cors);
      let v; try { v = await playUrun(env, urun, token); } catch (e) { return json({ kod: "play_hata", mesaj: String(e.message || e).slice(0, 120) }, 502, cors); }
      if (v.purchaseState !== 0) return json({ kod: v.purchaseState === 2 ? "beklemede" : "iptal" }, 400, cors);
      if (v.obfuscatedExternalAccountId && v.obfuscatedExternalAccountId !== await hesapKarmasi(kim.uid)) return json({ kod: "baska_hesap" }, 403, cors);
      // Aynı satın alma belgesi yalnızca bir kez krediye çevrilir
      const tk = "kt:" + (await hesapKarmasi("k:" + token)).slice(0, 40);
      const sahip = await env.HAK.get(tk);
      if (sahip && sahip !== kim.uid) return json({ kod: "baska_hesap" }, 403, cors);
      let bakiye;
      if (!sahip) {
        await env.HAK.put(tk, kim.uid);
        const onay = b.onay && typeof b.onay === "object" ? { tarih: String(b.onay.tarih || "").slice(0, 30), surum: String(b.onay.surum || "").slice(0, 8) } : null;
        bakiye = await krediEkle(env, kim.uid, KREDI_URUN[urun], { urun, adet: KREDI_URUN[urun], siparis: String(v.orderId || "").slice(0, 60), tarih: new Date().toISOString(), ...(onay ? { caymaOnay: onay } : {}) });
      } else bakiye = (await krediOku(env, kim.uid)).bakiye || 0;
      if (v.consumptionState !== 1) await playTuket(env, urun, token).catch(() => {});
      return json({ tamam: true, eklenen: sahip ? 0 : KREDI_URUN[urun], kredi: bakiye }, 200, cors);
    }
    /* ---------- Hesap verisi: profil, onaylar, kampanya izni, okuma geçmişi ----------
       KV: "hesap:<uid>" = {profil, guncelleme}, "gecmis:<uid>" = [okumalar], "pz:<uid>" = kampanya e-postası izni (yalnızca izin verenler) */
    if (url.pathname.startsWith("/api/hesap")) {
      const kim = await kimlikDogrula(req, env); if (!kim) return json({ kod: "giris_gerek" }, 401, cors);
      const hk = `hesap:${kim.uid}`, gk = `gecmis:${kim.uid}`, pk = `pz:${kim.uid}`;
      if (url.pathname === "/api/hesap" && req.method === "GET") {
        const [h, g] = await Promise.all([env.HAK.get(hk, "json"), env.HAK.get(gk, "json")]);
        return json({ profil: h?.profil || null, gecmis: g || [] }, 200, cors);
      }
      if (url.pathname === "/api/hesap/profil" && req.method === "PUT") {
        let b; try { b = await req.json(); } catch { return json({ kod: "istek" }, 400, cors); }
        const p = profilTemizle(b.profil); if (!p) return json({ kod: "istek" }, 400, cors);
        const eski = (await env.HAK.get(hk, "json"))?.profil;
        // Kampanya izni: açık rıza kaydı (tarih, dil, e-posta, metin sürümü). Geri alınırsa kayıt silinir.
        if (p.pazarlama?.onay) { if (!eski?.pazarlama?.onay || eski.pazarlama.tarih !== p.pazarlama.tarih) await env.HAK.put(pk, JSON.stringify({ eposta: kim.eposta, dil: p.onay?.dil || "", tarih: p.pazarlama.tarih, surum: p.pazarlama.surum })); }
        else await env.HAK.delete(pk);
        await env.HAK.put(hk, JSON.stringify({ profil: p, guncelleme: new Date().toISOString() }));
        return json({ tamam: true }, 200, cors);
      }
      if (url.pathname === "/api/hesap/gecmis" && req.method === "PUT") {
        let b; try { b = await req.json(); } catch { return json({ kod: "istek" }, 400, cors); }
        const g = Array.isArray(b.gecmis) ? b.gecmis.slice(0, 40) : null; if (!g) return json({ kod: "istek" }, 400, cors);
        const s = JSON.stringify(g); if (s.length > 600000) return json({ kod: "buyuk" }, 413, cors);
        await env.HAK.put(gk, s); return json({ tamam: true }, 200, cors);
      }
      // Hesap silme: sunucudaki tüm hesap verileri silinir (KVKK md. 7). Firebase hesabı uygulama tarafından ayrıca silinir.
      if (url.pathname === "/api/hesap" && req.method === "DELETE") {
        await Promise.all([hk, gk, pk, `abone:${kim.uid}`, `h:u:${kim.uid}`, krediKey(kim.uid)].map(k => env.HAK.delete(k)));
        return json({ tamam: true }, 200, cors);
      }
      return json({ kod: "bulunamadi" }, 404, cors);
    }

    if (!izinli && url.pathname.startsWith("/api/")) return json({ kod: "bolge", ulke, mesaj: "Logos henüz bölgende kullanılamıyor." }, 451, cors);

    // Yapay zekâ içeriği bildirimi (Google Play yapay zekâ içerik politikası)
    if (url.pathname === "/api/bildir" && req.method === "POST") {
      let b; try { b = await req.json(); } catch { return json({ kod: "istek" }, 400, cors); }
      const neden = ["uygunsuz", "yanlis", "zararli", "diger"].includes(b.neden) ? b.neden : "diger";
      if (!(await ipSinir(env, req, "r", 10))) return json({ kod: "cok_istek" }, 429, cors);
      const kayit = { neden, not: String(b.not || "").slice(0, 400), metin: String(b.metin || "").slice(0, 12000), picks: Array.isArray(b.picks) ? b.picks.slice(0, 6) : [], dil: String(b.dil || "").slice(0, 5), mod: String(b.mod || "").slice(0, 8), okuma: String(b.okuma || "").slice(0, 24), tarih: new Date().toISOString() };
      await env.HAK.put(`r:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`, JSON.stringify(kayit), { expirationTtl: 60 * 60 * 24 * 90 });
      return json({ tamam: true }, 200, cors);
    }

    if (url.pathname === "/api/hak" && req.method === "GET") {
      const cihaz = (url.searchParams.get("cihaz") || "").slice(0, 64);
      if (!cihaz) return json({ kod: "istek", mesaj: "Cihaz kimliği eksik." }, 400, cors);
      await istKaydet(env, req, cihaz);
      const kim = await kimlikDogrula(req, env);
      const pl = await katmanBul(env, url.searchParams.get("kod"), kim, cihaz);
      const rsH = url.searchParams.get("reklamsiz") === "1" && pl.katman === "ucretsiz" && !pl.sinirsiz; // reklam izni yok: haftada 7
      const kal = pl.sinirsiz ? kalanlar("elmas", await sayaclar(env, pl.sayac || "tam"), tamSinir(env)) : kalanlar(pl.katman, await sayaclar(env, kim ? "u:" + kim.uid : cihaz), rsH ? UCRETSIZ_REKLAMSIZ : null, pl.plan);
      const sahipH = kim ? "u:" + kim.uid : cihaz; const cH = await sayaclar(env, sahipH);
      // reklamsiz=1: kullanıcı reklam iznini vermemiş; reklam ve reklamla ek okuma sunulmaz, günlük ücretsiz kısa okuma reklamsız açılır
      const reklamsiz = url.searchParams.get("reklamsiz") === "1";
      const reklam = reklamAktif(env) && pl.katman === "ucretsiz" && !pl.sinirsiz && !reklamsiz
        ? { reklam: true, reklamKredi: await reklamKredisi(env, sahipH), ekGunKalan: Math.max(0, REKLAM_EK_GUN - cH.eg), ekHaftaKalan: Math.max(0, REKLAM_EK_HAFTA - cH.eh) } : { reklam: false, reklamsiz };
      const kredi = kim ? (await krediOku(env, kim.uid)).bakiye || 0 : 0;
      return json({ ...kal, ...reklam, kredi, hesap: !!kim, tamErisim: !!pl.sinirsiz, bitis: pl.bitis || null, hediye: !!pl.hediye, play: !!pl.play }, 200, cors);
    }

    if (url.pathname === "/api/okuma" && req.method === "POST") {
      let b; try { b = await req.json(); } catch { return json({ kod: "istek", mesaj: "Geçersiz istek." }, 400, cors); }
      const cihaz = String(b.cihaz || "").slice(0, 64);
      const hata = !cihaz ? "Cihaz kimliği eksik." : validatePicks(D, b.picks);
      if (hata) return json({ kod: "istek", mesaj: hata }, 400, cors);
      const pr = b.profil || {};
      const P = { burc: SIGN[pr.burc] ? pr.burc : null, yk: SIGN[pr.yk] ? pr.yk : "", ay: SIGN[pr.ay] ? pr.ay : "", niyet: ["genel", "iliski", "yol", "ic"].includes(pr.niyet) ? pr.niyet : "genel", soru: String(pr.soru || "").slice(0, 200) };
      if (!P.burc) return json({ kod: "istek", mesaj: "Burç bilgisi eksik." }, 400, cors);
      // Kriz içeriği (intihar / kendine zarar): okuma üretilmez, hak düşülmez; uygulama 112 yönlendirmesi gösterir
      if (krizVar(P.soru)) return json({ kod: "kriz", mesaj: "Bu konuda okuma yapılmıyor. Acil bir durumdaysan 112'yi ara." }, 422, cors);

      const kim = await kimlikDogrula(req, env);
      const pl = await katmanBul(env, b.kod, kim, cihaz); const katman = pl.katman;
      const k = pl.sinirsiz ? tamSinir(env) : katman === "ucretsiz" && b.reklamsiz === true ? UCRETSIZ_REKLAMSIZ : KATMANLAR[katman]; // reklam izni yoksa haftada 7
      const c = await sayaclar(env, pl.sinirsiz ? (pl.sayac || "tam") : kim ? "u:" + kim.uid : cihaz); // hesaplı kullanıcıda haklar hesaba bağlıdır
      const kal = kalanlar(katman, c, pl.sinirsiz || (katman === "ucretsiz" && b.reklamsiz === true) ? k : null, pl.plan);
      // Hesapsız ücretsiz kullanımda cihaz kimliği değiştirilerek sınırın aşılmasını önlemek için IP başına günlük üst sınır
      const ipKey = !kim && katman === "ucretsiz" ? `ip:${req.headers.get("cf-connecting-ip") || "?"}:${c.z.gun}` : null;
      const ipSay = ipKey ? +(await env.HAK.get(ipKey)) || 0 : 0;
      if (ipKey && ipSay >= (+env.IP_GUNLUK || 6)) return json({ kod: "hak_bitti", mesaj: "Bugünkü okuma hakkın doldu.", ...kal, gunKalan: 0 }, 429, cors);
      // Ücretsiz planda: hak bittiyse reklamla kazanılan ek okuma kullanılabilir
      const sahip = pl.sinirsiz ? null : kim ? "u:" + kim.uid : cihaz;
      const reklamPlan = reklamAktif(env) && katman === "ucretsiz" && !pl.sinirsiz && b.reklamsiz !== true; // reklam izni yoksa ek okuma yok
      const kredi = reklamPlan ? await reklamKredisi(env, sahip) : 0;
      let ekOkuma = false, krediOkuma = 0, krediBakiye = 0; // krediOkuma: bu okumada harcanacak kredi
      if (kal.gunKalan <= 0 || kal.haftaKalan <= 0) {
        const ekVar = reklamPlan && c.eg < REKLAM_EK_GUN && c.eh < REKLAM_EK_HAFTA;
        if (b.kredi === true && kim && !pl.sinirsiz) {
          krediBakiye = (await krediOku(env, kim.uid)).bakiye || 0;
          krediOkuma = b.mod === "derin" && krediBakiye >= KREDI_BEDEL.derin ? KREDI_BEDEL.derin : KREDI_BEDEL.tam;
          if (krediBakiye < krediOkuma) return json({ kod: "kredi_yok", mesaj: "Okuma kredin kalmadı.", ...kal, kredi: krediBakiye }, 402, cors);
        }
        else if (ekVar && kredi > 0) ekOkuma = true;
        else return json({ kod: "hak_bitti", mesaj: kal.gunKalan <= 0 ? "Bugünkü okuma hakkın doldu." : "Bu haftaki okuma hakkın doldu.", ...kal, reklamla: ekVar }, 429, cors);
      }
      let mod = pl.sinirsiz && OKUMALAR[b.mod] ? b.mod : k.okuma; // tam erişimde istenen okuma türü denenebilir
      if (b.mod === "derin" && k.okuma === "tam" && kal.derinKalan > 0) mod = "derin";
      if (mod === "derin" && kal.derinKalan <= 0) mod = "tam"; // Altın / Elmas derin sınırı dolduysa tam okumaya düşer
      if (krediOkuma) mod = krediOkuma === KREDI_BEDEL.derin ? "derin" : "tam"; // kredili okuma: 1 kredi Tam, 2 kredi Derin

      const A = analyze(D, b.picks, P);
      const dil = DIL_PAKETI[b.dil] && DILLER[b.dil]?.hazir ? b.dil : "tr";
      const yerel = dil === "tr" ? null : yerelIstem(dil, DIL_PAKETI[dil][0], DIL_PAKETI[dil][1], A.cs);
      // Aynı kişinin son okumaları (yalnızca kart kodları ve tarih; tekrar eden kartı bağlamak için)
      const kodlar = new Set(D.cards.map(x => x.kod));
      const gecmis = (Array.isArray(b.gecmis) ? b.gecmis : []).slice(0, 3).map(g => ({ tarih: String(g?.tarih || "").slice(0, 30), picks: (Array.isArray(g?.picks) ? g.picks : []).slice(0, 6).map(p => ({ kod: String(p?.kod || ""), o: p?.o === "Y" ? "Y" : "D" })).filter(p => kodlar.has(p.kod)) })).filter(g => g.picks.length && !isNaN(Date.parse(g.tarih)));
      const p = buildPrompt(D, A, P, mod, yerel, { zaman: Date.now(), gecmis });
      const up = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: p.model, max_tokens: p.maxTokens, stream: true, ...(OKUMALAR[mod]?.ek || {}), system: p.system, messages: [{ role: "user", content: p.user }] }),
      });
      if (!up.ok || !up.body) {
        console.log("anthropic", up.status, await up.text().catch(() => ""));
        return json({ kod: "yz_hata", mesaj: "Yorum şu an üretilemiyor. Biraz sonra tekrar dene." }, 502, cors);
      }
      // Hak, yapay zekâ yanıtı başladıktan sonra düşülür
      const derin = mod === "derin";
      if (ipKey && !ekOkuma && !krediOkuma) await env.HAK.put(ipKey, String(ipSay + 1), { expirationTtl: 60 * 60 * 26 });
      if (kredi > 0 && !krediOkuma) await env.HAK.put(krediAnahtari(sahip), String(kredi - 1), { expirationTtl: 3600 }); // izlenen reklam bu okumada kullanıldı
      const eskiSayac = { gun: c.z.gun, hafta: c.z.hafta, ay: c.z.ay, gn: c.gun, hn: c.hafta, dn: c.ay, dw: c.dh, eg: c.eg, eh: c.eh };
      if (krediOkuma) await krediEkle(env, kim.uid, -krediOkuma); // plan sayaçları değişmez
      else await env.HAK.put(c.key, JSON.stringify(ekOkuma ? { ...eskiSayac, eg: c.eg + 1, eh: c.eh + 1 } : { ...eskiSayac, gn: c.gun + 1, hn: c.hafta + 1, dn: c.ay + (derin ? 1 : 0), dw: c.dh + (derin ? 1 : 0) }), { expirationTtl: 60 * 60 * 24 * 40 });

      // Anthropic olay akışını düz metne çevir
      // Metin gelmeden biterse (ör. sınır, ret, akış hatası) uygulamaya "\u0001HATA:<sebep>" satırı gönderilir.
      const dec = new TextDecoder(), enc = new TextEncoder(); let buf = "", metinVar = false, durus = "", akisHata = "";
      const ts = new TransformStream({
        transform(chunk, ctl) {
          buf += dec.decode(chunk, { stream: true });
          let i; while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith("data:")) continue;
            try {
              const ev = JSON.parse(line.slice(5));
              if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) { metinVar = true; ctl.enqueue(enc.encode(ev.delta.text)); }
              else if (ev.type === "message_delta" && ev.delta?.stop_reason) durus = ev.delta.stop_reason;
              else if (ev.type === "error") akisHata = ev.error?.type || "error";
            } catch {}
          }
        },
        async flush(ctl) {
          if (durus && durus !== "end_turn") console.log("durus", durus, mod);
          if (!metinVar) {
            console.log("bos_yanit", durus, akisHata, mod);
            ctl.enqueue(enc.encode("\u0001HATA:" + (akisHata || durus || "bos")));
            // Yorum gelmediyse düşülen hak geri verilir
            if (krediOkuma) await krediEkle(env, kim.uid, krediOkuma);
            else await env.HAK.put(c.key, JSON.stringify(eskiSayac), { expirationTtl: 60 * 60 * 24 * 40 });
            if (ipKey && !ekOkuma && !krediOkuma) await env.HAK.put(ipKey, String(ipSay), { expirationTtl: 60 * 60 * 26 });
            if (kredi > 0 && !krediOkuma) await env.HAK.put(krediAnahtari(sahip), String(kredi), { expirationTtl: 3600 });
          }
        },
      });
      return new Response(up.body.pipeThrough(ts), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-mod": mod, "x-gun-kalan": String(ekOkuma ? 0 : kal.gunKalan - 1), "x-hafta-kalan": String(ekOkuma ? kal.haftaKalan : kal.haftaKalan - 1), "x-ek-okuma": ekOkuma ? "1" : "0", "x-kredi": krediOkuma ? String(krediBakiye - krediOkuma) : "", ...cors } });
    }
    return json({ kod: "yok", mesaj: "Bulunamadı." }, 404, cors);
  }
}
