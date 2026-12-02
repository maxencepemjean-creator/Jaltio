// Relais Jaltio (Cloudflare Worker) — version du 27/11/2026 (Free = 3 CV + 1 lettre offerte, pass 30 jours en paiement unique)
//
// 1) Relais Claude : garde la clé Anthropic côté serveur ; le navigateur n'envoie qu'un code d'accès
//    (code testeur du secret CODES, ou code d'abonné créé automatiquement après un paiement Stripe).
// 2) Synchronisation entre appareils (routes /sync/*) : le serveur ne reçoit qu'un bloc CHIFFRÉ dans le
//    navigateur (AES-GCM, clé dérivée du mot de passe par PBKDF2) et un identifiant haché. Il ne voit jamais
//    l'e-mail, le mot de passe ni le contenu des CV.
//
// À créer dans Cloudflare :
//   Secrets (Settings > Variables and Secrets, type « Secret ») :
//     ANTHROPIC_KEY  = la clé sk-ant-... dédiée à Jaltio
//     CODES          = codes testeurs séparés par des virgules, ex. « maman-7k2, julien-p9x »
//     STRIPE_KEY            = clé RESTREINTE Stripe (rk_test_… puis rk_live_…), droit « Checkout Sessions : lecture » uniquement
//     STRIPE_WEBHOOK_SECRET = secret de signature du webhook Stripe (whsec_…)
//     STRIPE_KEY doit avoir les droits : Checkout Sessions (lecture), Customers (lecture), Subscriptions (écriture)
//     MAIL_SECRET           = secret partagé avec le workflow n8n des e-mails (en-tête x-jaltio-secret)
//     MAILS_WEBHOOK         = (facultatif) adresse du workflow n8n « [JLT] 05 - E-mails clients » ; par défaut MAILS_DEFAUT ci-dessous
//     (MAIL_WEBHOOK, ancien workflow « [JLT] 03 », n'est plus utilisé)
//   Base D1 liée au Worker (Settings > Bindings > Add > D1 database), nom de variable : DB
//   Tables : voir worker/schema.sql (à coller dans l'onglet Console de la base D1)
//   Stripe : webhook vers https://jalon-relais.jalon-emploi.workers.dev/stripe/webhook
//            (événements checkout.session.completed, customer.subscription.updated, customer.subscription.deleted)
//            Lien de paiement : redirection après paiement vers https://jaltio.fr/?paye={CHECKOUT_SESSION_ID}
//   Déclencheur planifié (Settings > Triggers > Cron) : « 0 3 * * * » (chaque nuit : avertissements et suppressions à 6 mois)
//   Base D1 : exécuter une fois worker/migration-2026-10-25.sql (colonnes fin, averti, accepte, code_h)
//   Base D1 : exécuter une fois worker/migration-2026-11-02.sql (table gratuits : offre Free)
//   (facultatif) OFFRES_WEBHOOK = adresse du workflow n8n de recherche d'offres ; par défaut OFFRES_DEFAUT ci-dessous
//   (facultatif) MAILS_FREE_WEBHOOK = adresse du workflow n8n des e-mails Free ; par défaut MAILS_FREE_DEFAUT ci-dessous
//   Base D1 : exécuter une fois worker/migration-2026-11-26.sql (table retractations : fonction de rétractation en ligne, art. L221-21)
//   Base D1 : exécuter une fois worker/migration-2026-11-26-secours.sql (code de secours : mot de passe oublié)
//   Workflow n8n « [JLT] 05 » : gérer aussi le type « secours » (e-mail contenant le code de secours du compte)
//   Workflow n8n « [JLT] 05 - E-mails clients » : gérer les types « retractation » (accusé de réception au client) et « retractation_admin » (alerte à contact@jaltio.fr)
//   Base D1 : exécuter une fois worker/migration-2026-11-27.sql (colonne lettres de conso : lettre offerte en Free)
//   (facultatif, pass 30 jours) Variable PASS_LIEN = identifiant du lien de paiement Stripe du pass (plink_…) ; sans elle, aucun pass n'est accepté
//   Workflow n8n « [JLT] 07 - E-mails clients » : gérer le type « bienvenue_pass » (code de validation + date de fin du pass)
//   Mot de passe oublié par lien e-mail (27/11/2026) : secret CLE_COMPTES (au moins 32 caractères aléatoires, ne JAMAIS le changer :
//   il protège la clé de chaque compte) + worker/migration-2026-11-27-reinit.sql ; e-mail type « reinitialisation » dans [JLT] 07.
//   (facultatif) Variable PREAVIS_FREE = « oui » pour envoyer l'e-mail de préavis aux comptes Free créés avant FREE_LETTRE
//   Console d'administration (jaltio.fr/console/) : secret ADMIN_MOT_DE_PASSE (au moins 16 caractères). Sans lui, la console est fermée.

const ORIGINES = ["https://maxencepemjean-creator.github.io", "https://jaltio.fr", "https://www.jaltio.fr", "https://jaltio.pages.dev"];   // jaltio.pages.dev : adresse de test Cloudflare Pages
const MODELES = ["claude-sonnet-5-5", "claude-haiku-5-5"];
// Poids de coût par rapport à Sonnet 5.5 (2 $ / 10 $ par M jetons) : Haiku 5.5 = 0,10 $ / 0,50 $, soit 5 %.
// La table conso enregistre des « jetons équivalent Sonnet » : coût en $ = (tokens_in × 2 + tokens_out × 10) / 1e6 + recherches × 0,01.
const POIDS_MODELE = { "claude-sonnet-5-5": 1, "claude-haiku-5-5": 0.05 };
const MAX_TOKENS = 16000;

const MAX_BODY = 1900000;              // octets : requête de synchro complète (D1 limite une ligne à 2 Mo)
const CONSERVATION_JOURS = 400;        // comptes sans abonnement (codes testeurs) : supprimés après ce délai sans aucune connexion
const APRES_FIN_JOURS = 183;           // comptes d'abonnés : supprimés 6 mois après la fin de l'abonnement
const PREAVIS_JOURS = 7;               // e-mail d'avertissement envoyé 7 jours avant la suppression
const MAILS_DEFAUT = "https://n8n.srv1136752.hstgr.cloud/webhook/jaltio-mails";
const MAILS_FREE_DEFAUT = "https://n8n.srv1136752.hstgr.cloud/webhook/jaltio-mails-free";
const OFFRES_DEFAUT = "https://n8n.srv1136752.hstgr.cloud/webhook/jaltio-offres";   // [JLT] 26 - Recherche d'offres Careerjet
const FREE_INACTIF_JOURS = 365;        // comptes Free : données en ligne supprimées après 12 mois sans connexion
const LIMITES = {                      // [nombre max, fenêtre en secondes]
  ip:       [90, 60],                  // toutes routes /sync, par adresse (hachée)
  compte:   [30, 60],                  // toutes routes /sync, par identifiant
  echecs:   [8, 900],                  // mots de passe faux, par identifiant
  creation: [5, 3600],                 // créations de compte, par adresse (hachée)
  code_h:   [40, 3600],                // appels Claude par code d'accès et par heure
  code_j:   [150, 86400],              // appels Claude par code d'accès et par jour
  paiement: [20, 3600],                // récupérations de code après paiement, par adresse (hachée)
  compte_abo: [20, 3600],              // consultations et résiliations d'abonnement, par adresse (hachée)
  otp_ip:   [30, 3600],                // essais de code de validation, par adresse (hachée)
  otp:      [8, 3600],                 // essais de code de validation, par paiement
  otp_j:    [20, 86400],               // essais de code de validation, par paiement et par jour (le code ne change jamais : plafond contre les essais en série)
  renvoi:   [3, 3600],                 // renvois du mail de validation, par paiement
  free_ip:  [5, 86400],                // inscriptions Free (nouvelles adresses), par adresse IP (hachée) et par jour
  free_ip_h:[6, 3600],                 // demandes d'inscription Free (nouvelles ou déjà connues), par adresse IP et par heure
  retract:  [5, 3600],
  admin:    [5, 900],                  // mots de passe faux sur la console, par adresse IP (hachée)                 // déclarations de rétractation en ligne, par adresse IP (hachée) et par heure
  echecs_r: [5, 3600],
  oubli_ip: [5, 3600],                 // demandes de lien « mot de passe oublié », par adresse IP (hachée) et par heure
  oubli:    [3, 86400],                // liens « mot de passe oublié » envoyés, par compte et par jour
  reinit:   [10, 3600],                // ouvertures d'un lien de réinitialisation, par adresse IP (hachée)                 // codes de secours faux, par identifiant et par heure
  mail_r:   [3, 86400],                // e-mails du code de secours, par identifiant et par jour
  offres:   [60, 3600],                // recherches d'offres (Careerjet), par code d'accès et par heure
  offres_ip:[120, 3600],               // recherches d'offres, par adresse IP (hachée) et par heure
  free_jour:[20, 86400],               // inscriptions Free nouvelles, tous visiteurs confondus, par jour (garde-fou de coût ; 200 avant le 07/11)
};

// Quotas mensuels par offre (mois calendaire). Les codes testeurs (secret CODES) n'ont pas de quota mensuel.
// « generations » = création ou régénération d'un CV et d'une lettre (requêtes à plus de SEUIL_GENERATION jetons max) ;
// « autres » = petits appels (lecture d'offre, coach, analyse du parcours…) : garde-fou de coût.
// Offre Free : quota « à vie » (vie: true) — 3 CV au total, régénérations comprises, + 1 lettre offerte (lettres: 1) ; ni coach.
// Quotas revus le 07/11/2026 (analyse des coûts) : Essentiel 50 + 300 → 30 + 100 ; Free 10 + 30 → 5 + 15.
// Pro et Ultra ne sont pas encore en vente : leurs quotas sont prêts pour l'ouverture.
// 08/11/2026 : Pro 60 + 150 → 45 + 120, Ultra 120 + 300 → 90 + 200 (rentables à quota plein avec 20 % de commission ambassadrice).
const QUOTAS = {
  essentiel: { generations: 30, autres: 100 },
  pro:       { generations: 45, autres: 120 },
  ultra:     { generations: 90, autres: 200 },
  free:      { generations: 3, lettres: 1, autres: 15, vie: true },
  // Pass 30 jours (paiement unique, sans renouvellement), proposé seulement en sortie : quota sur toute la durée du pass.
  // Prix et quota À CONFIRMER avec le vrai coût par CV (requête D1) avant la mise en vente.
  pass:      { generations: 15, autres: 50, vie: true },
};
const PASS_JOURS = 30;
// Comptes Free créés avant le changement : ils gardent 10 CV + 30 demandes (CGV art. 4 bis : préavis de 30 jours).
const FREE_ANCIEN = { generations: 10, autres: 30, vie: true };
const FREE_CHANGEMENT = Date.parse("2026-11-07T11:00:00+01:00");
const FREE_07_11 = { generations: 5, autres: 15, vie: true };          // comptes Free créés entre le 07/11/2026 et FREE_LETTRE
// Free = 3 CV + 1 lettre offerte pour les comptes créés à partir de FREE_LETTRE (date de mise en ligne, À AJUSTER le jour du
// déploiement, en même temps que les CGV et l'e-mail de préavis). Les comptes plus anciens gardent leurs limites jusqu'à
// FREE_FIN_PREAVIS (préavis de 30 jours de l'art. 4 bis : l'e-mail doit partir au plus tard le 02/12/2026), puis passent à 3 CV + 1 lettre.
const FREE_LETTRE = Date.parse("2026-11-27T15:00:00+01:00");
const FREE_FIN_PREAVIS = Date.parse("2027-01-01T00:00:00+01:00");   // CGV art. 4 bis : anciennes limites jusqu'au 31/12/2026 inclus
function quotaDe(acces) {
  if (acces.offre !== "free") return QUOTAS[acces.offre];
  const cree = Number(acces.cree) || 0;
  if (cree && cree < FREE_LETTRE && maintenant() < FREE_FIN_PREAVIS) return cree < FREE_CHANGEMENT ? FREE_ANCIEN : FREE_07_11;
  if (maintenant() < FREE_LETTRE) return FREE_07_11;                   // tant que la nouvelle offre n'est pas en ligne
  return QUOTAS.free;
}
// Ajouté au prompt système des appels Free : jamais de lettre de motivation (fonction réservée aux abonnés)
const CONSIGNE_FREE = "\n\nOFFRE GRATUITE : ne rédige JAMAIS de lettre de motivation, quelle que soit la demande. Mets toujours \"lettre\": null.";
const SEUIL_GENERATION = 8000;
const OFFRE_PAR_DEFAUT = "essentiel";  // offre attribuée à un paiement (une seule offre en vente pour l'instant)
// Accès offert (proches, testeurs) : abonnement Stripe pris avec un code promo du coupon COUPON_OFFERT (100 %, à vie).
// L'offre « offert » n'a aucun quota mensuel et aura accès à toutes les fonctions, y compris celles de Pro.
const COUPON_OFFERT = "JALTIO_OFFERT";

const RE_ID = /^[0-9a-f]{64}$/;
const RE_B64 = /^[A-Za-z0-9+/]+={0,2}$/;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-jalon-code, x-jaltio-admin",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function reponse(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...cors(origin) },
  });
}
const erreur = (status, message, origin, extra) => reponse({ error: { message }, ...(extra || {}) }, status, origin);

async function sha256hex(texte) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texte));
  return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function egal(a, b) {                  // comparaison à temps constant
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const maintenant = () => Date.now();
const moisCourant = () => new Date().toISOString().slice(0, 7);   // « 2026-10 »

async function hmacHex(secret, texte) {
  const cle = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cle, new TextEncoder().encode(texte));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, "0")).join("");
}

/* ---------- Codes d'accès : testeurs (secret CODES) et abonnés (table abonnes) ---------- */
function nouveauCode() {               // ex. « jal-7k2m-p9xq » (sans 0/o/1/l pour éviter les confusions)
  const alpha = "23456789abcdefghijkmnpqrstuvwxyz", r = crypto.getRandomValues(new Uint8Array(8));
  const c = [...r].map(x => alpha[x % alpha.length]).join("");
  return "jal-" + c.slice(0, 4) + "-" + c.slice(4);
}
async function verifierCode(env, code) {      // renvoie { offre, cree, fin } si le code est valable, sinon null
  if (!code) return null;
  const codes = String(env.CODES || "").split(",").map(c => c.trim()).filter(Boolean);
  if (codes.includes(code)) return { offre: "testeur" };
  if (!env.DB || !/^jal-[a-z0-9]{4}-[a-z0-9]{4}$/.test(code)) return null;
  const row = await env.DB.prepare("SELECT offre, actif, cree, fin FROM abonnes WHERE code = ?1").bind(code).first();
  if (!row || row.actif !== 1) return null;
  if (row.offre === "pass" && !(Number(row.fin) > maintenant())) return null;   // pass expiré (le cron de la nuit le passe à actif = 0)
  return { offre: row.offre, cree: row.cree, fin: row.fin };
}

// Empreinte d'un code d'abonné (table abonnes, actif ou non) ; null pour un code testeur ou inconnu
async function codeAbonneH(env, code) {
  if (!env.DB || !/^jal-[a-z0-9]{4}-[a-z0-9]{4}$/.test(code || "")) return null;
  const row = await env.DB.prepare("SELECT code FROM abonnes WHERE code = ?1").bind(code).first();
  return row ? await sha256hex("code|" + code) : null;
}

/* ---------- Limites de requêtes (compteurs atomiques dans D1) ---------- */
async function compter(env, cle, fenetre) {
  const s = Math.floor(Date.now() / 1000), w = Math.floor(s / fenetre);
  const row = await env.DB.prepare(
    "INSERT INTO rate (k, n, exp) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n"
  ).bind(cle + ":" + w, (w + 1) * fenetre + 60).first();
  return row ? row.n : 1;
}
async function lire(env, cle, fenetre) {
  const w = Math.floor(Math.floor(Date.now() / 1000) / fenetre);
  const row = await env.DB.prepare("SELECT n FROM rate WHERE k = ?1").bind(cle + ":" + w).first();
  return row ? row.n : 0;
}
async function sous_limite(env, cle, [max, fenetre]) { return (await compter(env, cle, fenetre)) <= max; }

// Demandes à Claude en cours, par code d'accès (02/12/2026). Le quota est lu AVANT l'appel et décompté APRÈS : sans ce compteur,
// des requêtes lancées en même temps lisaient toutes le même total et passaient (ex. 40 CV d'un coup sur un compte Free à 3 CV).
// Chaque demande prend une place, la rend à la fin ; les places prises comptent comme déjà consommées dans le contrôle du quota.
// Une place jamais rendue (Worker coupé, onglet fermé) est oubliée au plus tard EN_COURS_DUREE secondes après la première.
const EN_COURS_MAX = 4;
const EN_COURS_DUREE = 300;
async function prendrePlace(env, h) {
  const s = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    "INSERT INTO rate (k, n, exp) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET " +
    "n = CASE WHEN exp < ?3 THEN 1 ELSE n + 1 END, exp = CASE WHEN exp < ?3 THEN ?2 ELSE exp END RETURNING n"
  ).bind("vol:" + h, s + EN_COURS_DUREE, s).first();
  return row ? row.n : 1;
}
async function rendrePlace(env, h) {
  try { await env.DB.prepare("UPDATE rate SET n = MAX(n - 1, 0) WHERE k = ?1").bind("vol:" + h).run(); } catch (e) {}
}

/* ---------- Abonnement rattaché au compte ----------
   Un code actif envoyé par un appareil connecté lie l'abonnement au compte (id = SHA-256 de l'e-mail).
   Tout appareil qui se connecte au compte récupère ensuite le bon code : plus de code périmé coincé dans un navigateur. */
async function lierCompte(env, compte, code) {
  try {
    if (!compte || !/^jal-[a-z0-9]{4}-[a-z0-9]{4}$/.test(code || "")) return;
    await env.DB.prepare("UPDATE abonnes SET compte = ?1 WHERE code = ?2 AND actif = 1 AND compte IS NULL").bind(compte, code).run();
  } catch (e) {}                              // colonne absente (migration du 06/11 pas encore faite) : on ignore
}
async function codeDuCompte(env, compte) {
  try {
    const r = await env.DB.prepare(
      "SELECT code FROM abonnes WHERE compte = ?1 AND actif = 1 AND (offre <> 'pass' OR fin > ?2) ORDER BY CASE offre WHEN 'offert' THEN 0 WHEN 'pro' THEN 1 WHEN 'essentiel' THEN 2 WHEN 'pass' THEN 3 ELSE 4 END, cree DESC LIMIT 1"
    ).bind(compte, maintenant()).first();
    return r ? r.code : null;
  } catch (e) { return null; }
}

/* ---------- Synchronisation ---------- */
async function verifierAuth(env, id, auth, row) {
  const [max, fenetre] = LIMITES.echecs;
  if ((await lire(env, "echec:" + id, fenetre)) >= max) return "bloque";
  if (!RE_ID.test(auth || "") || !egal(await sha256hex(auth), row.auth)) {
    await compter(env, "echec:" + id, fenetre);
    return "refuse";
  }
  return "ok";
}

// Code de secours (mot de passe oublié) : le navigateur chiffre la clé des données avec une clé tirée du code de secours.
// Le serveur garde l'empreinte du jeton tiré de ce code et l'enveloppe chiffrée ; il ne connaît ni le code, ni la clé.
async function verifierSecours(env, id, rauth, row) {
  const [max, fenetre] = LIMITES.echecs_r;
  if ((await lire(env, "echec_r:" + id, fenetre)) >= max) return "bloque";
  if (!row.r_auth || !RE_ID.test(rauth || "") || !egal(await sha256hex(rauth), row.r_auth)) {
    await compter(env, "echec_r:" + id, fenetre);
    return "refuse";
  }
  return "ok";
}
const enveloppeValide = b => RE_B64.test(b.rsalt || "") && b.rsalt.length === 24 && RE_ID.test(b.rauth || "")
  && RE_B64.test(b.riv || "") && b.riv.length === 16 && RE_B64.test(b.renv || "") && b.renv.length < 400;

// ---------- Mot de passe oublié (option B, 27/11/2026) ----------
// Le navigateur dépose la clé de ses données ; le serveur la garde chiffrée avec le secret CLE_COMPTES (AES-GCM, lié à l'identifiant).
// Avec un lien reçu par e-mail (valable 1 heure, utilisable une fois), le serveur rend cette clé : les documents sont conservés.
const REINIT_MINUTES = 60;
async function cleServeur(env) {
  const brut = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("jaltio-comptes-v1|" + env.CLE_COMPTES));
  return crypto.subtle.importKey("raw", brut, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const b64 = u8 => btoa(String.fromCharCode(...new Uint8Array(u8)));
const deB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function emballerCle(env, id, cle) {        // cle = clé AES du compte (base64, 32 octets) → { iv, env } chiffrés avec CLE_COMPTES
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, await cleServeur(env), deB64(cle));
  return { iv: b64(iv), env: b64(ct) };
}
async function garderCle(env, id, cle) {
  const e = await emballerCle(env, id, cle);
  await env.DB.prepare("UPDATE sync SET k_iv = ?1, k_env = ?2 WHERE id = ?3").bind(e.iv, e.env, id).run();
}
async function rendreCle(env, row) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deB64(row.k_iv), additionalData: new TextEncoder().encode(row.id) }, await cleServeur(env), deB64(row.k_env));
  return b64(pt);
}
const cleValide = c => RE_B64.test(c || "") && c.length === 44;
// Le lien est lié à l'empreinte du mot de passe actuel (pas à la version des données, qui change à chaque synchronisation) :
// il ne sert qu'une fois, puisque le nouveau mot de passe change cette empreinte.
async function jetonReinit(env, id, exp, auth) { return hmacHex(env.CLE_COMPTES, "reinit|" + id + "|" + exp + "|" + auth); }
// Lien « id.expiration.signature » : refusé s'il a expiré ou si le mot de passe a changé depuis
// Renvoie "" si le lien est bon, sinon la raison (journalisée, et affichée en petit pour le diagnostic)
async function lireJeton(env, jeton, row) {
  const m = /^([0-9a-f]{64})\.(\d{13})\.([0-9a-f]{64})$/.exec(String(jeton || ""));
  if (!m) return "format";
  if (!row || row.id !== m[1]) return "compte";
  if (!row.k_env) return "cle";
  if (!env.CLE_COMPTES) return "config";
  if (Number(m[2]) < maintenant()) return "expire";
  return egal(m[3], await jetonReinit(env, m[1], m[2], row.auth)) ? "" : "signature";
}
const lienRefuse = (origin, raison) => { console.log("reinit refusé :", raison); return erreur(410, "Ce lien a expiré ou a déjà servi. Demandez-en un nouveau depuis « Mot de passe oublié ? ». (code : " + raison + ")", origin, { raison }); };

async function synchro(request, env, origin, chemin) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  if (!env.DB) return erreur(503, "La synchronisation n'est pas encore configurée côté serveur.", origin);

  const declare = Number(request.headers.get("content-length") || 0);
  if (declare > MAX_BODY) return erreur(413, "Données trop volumineuses.", origin);
  const texte = await request.text();
  if (texte.length > MAX_BODY) return erreur(413, "Données trop volumineuses.", origin);
  let b; try { b = JSON.parse(texte); } catch (e) { return erreur(400, "Requête illisible.", origin); }
  if (!b || !RE_ID.test(b.id || "")) return erreur(400, "Identifiant invalide.", origin);

  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  if (!(await sous_limite(env, "ip:" + ip, LIMITES.ip)) || !(await sous_limite(env, "id:" + b.id, LIMITES.compte)))
    return erreur(429, "Trop de demandes. Patientez une minute.", origin);

  // Nettoyage opportuniste des compteurs périmés
  if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM rate WHERE exp < ?1").bind(Math.floor(Date.now() / 1000)).run();

  const row = await env.DB.prepare("SELECT * FROM sync WHERE id = ?1").bind(b.id).first();

  if (chemin === "/sync/meta") {
    return reponse(row ? { exists: true, salt: row.salt, version: row.version, updated: row.updated, secours: !!row.r_auth, rsalt: row.r_salt || null, cle: !!row.k_env } : { exists: false }, 200, origin);
  }

  // Dépôt de la clé du compte (après chaque connexion ou création, tant que le serveur ne l'a pas)
  if (chemin === "/sync/cle-pose") {
    if (!row) return erreur(404, "Aucun compte pour cet identifiant.", origin);
    if (!env.CLE_COMPTES || String(env.CLE_COMPTES).length < 32) return erreur(503, "Récupération de mot de passe non configurée.", origin);
    const a = await verifierAuth(env, b.id, b.auth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans 15 minutes.", origin);
    if (a !== "ok") return erreur(401, "Identifiant ou mot de passe incorrect.", origin);
    if (!cleValide(b.cle)) return erreur(400, "Clé invalide.", origin);
    await garderCle(env, b.id, b.cle);
    return reponse({ ok: true }, 200, origin);
  }

  // Mot de passe oublié, étape 1 : { id, email } → e-mail avec un lien (réponse identique que le compte existe ou non)
  if (chemin === "/sync/oubli") {
    const email = String(b.email || "").trim().toLowerCase();
    if (!(await sous_limite(env, "oubli_ip:" + ip, LIMITES.oubli_ip))) return erreur(429, "Trop de demandes. Réessayez dans une heure.", origin);
    if (row && row.k_env && env.CLE_COMPTES && (await sha256hex("jalon-sync-v1|" + email)) === b.id
        && (await sous_limite(env, "oubli:" + b.id, LIMITES.oubli))) {
      const exp = String(maintenant() + REINIT_MINUTES * 60000);
      const lien = "https://jaltio.fr/app/?reinit=" + b.id + "." + exp + "." + (await jetonReinit(env, b.id, exp, row.auth));
      const ok = await envoyerMail(env, { type: "reinitialisation", email, lien, date: REINIT_MINUTES + " minutes" });
      console.log("oubli : lien envoyé", ok);
    } else {
      console.log("oubli : rien envoyé", { compte: !!row, cle: !!(row && row.k_env), config: !!env.CLE_COMPTES });
    }
    return reponse({ ok: true }, 200, origin);
  }

  // Étape 2 : avec le lien, le navigateur récupère la clé et les données pour les rechiffrer avec le nouveau mot de passe
  if (chemin === "/sync/reinit-get") {
    if (!(await sous_limite(env, "reinit:" + ip, LIMITES.reinit))) return erreur(429, "Trop d'essais. Réessayez dans une heure.", origin);
    const raison = await lireJeton(env, b.jeton, row);
    if (raison) return lienRefuse(origin, raison);
    return reponse({ cle: await rendreCle(env, row), iv: row.iv, ct: row.ct, version: row.version }, 200, origin);
  }

  // Étape 3 : nouveau mot de passe (nouveau jeton d'accès, nouveau sel, données rechiffrées, nouvelle clé gardée)
  if (chemin === "/sync/reinit") {
    const raison = await lireJeton(env, b.jeton, row);
    if (raison) return lienRefuse(origin, raison + "-2");
    if (!RE_ID.test(b.auth || "") || !RE_B64.test(b.salt || "") || b.salt.length !== 24 || !cleValide(b.cle)) return erreur(400, "Nouveau mot de passe invalide.", origin);
    if (!RE_B64.test(b.iv || "") || b.iv.length !== 16 || !RE_B64.test(b.ct || "") || b.ct.length > MAX_BODY - 2000) return erreur(400, "Bloc invalide.", origin);
    const t = maintenant(), k = await emballerCle(env, b.id, b.cle);   // tout en une seule écriture : jamais de clé gardée périmée
    const r = await env.DB.prepare(
      "UPDATE sync SET auth = ?1, salt = ?2, iv = ?3, ct = ?4, version = version + 1, updated = ?5, accessed = ?5, size = ?6, r_salt = NULL, r_auth = NULL, r_iv = NULL, r_env = NULL, k_iv = ?9, k_env = ?10 WHERE id = ?7 AND version = ?8"
    ).bind(await sha256hex(b.auth), b.salt, b.iv, b.ct, t, b.ct.length, b.id, row.version, k.iv, k.env).run();
    if (!r.meta || r.meta.changes !== 1) return erreur(409, "Vos données ont changé entre-temps. Recommencez.", origin, { conflict: true });
    await env.DB.prepare("DELETE FROM rate WHERE substr(k, 1, ?2) = ?1").bind("echec:" + b.id + ":", ("echec:" + b.id + ":").length).run();   // pas de LIKE : D1 refuse les motifs de plus de 50 octets
    return reponse({ ok: true, version: row.version + 1 }, 200, origin);
  }

  if (chemin === "/sync/get") {
    if (!row) return erreur(404, "Aucune donnée en ligne pour cet identifiant.", origin);
    const a = await verifierAuth(env, b.id, b.auth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans 15 minutes.", origin);
    if (a !== "ok") return erreur(401, "Identifiant ou mot de passe incorrect.", origin);
    await env.DB.prepare("UPDATE sync SET accessed = ?1 WHERE id = ?2").bind(maintenant(), b.id).run();
    await lierCompte(env, b.id, (request.headers.get("x-jalon-code") || "").trim());
    const code = await codeDuCompte(env, b.id);
    return reponse({ salt: row.salt, iv: row.iv, ct: row.ct, version: row.version, updated: row.updated, code }, 200, origin);
  }

  if (chemin === "/sync/put") {
    if (!RE_B64.test(b.iv || "") || b.iv.length !== 16) return erreur(400, "Bloc invalide.", origin);
    if (!RE_B64.test(b.ct || "") || b.ct.length > MAX_BODY - 2000) return erreur(413, "Données trop volumineuses.", origin);
    const baseVersion = Number.isInteger(b.baseVersion) ? b.baseVersion : -1;

    if (!row) {                                              // création du compte
      const code = (request.headers.get("x-jalon-code") || "").trim();
      if (!(await verifierCode(env, code))) return erreur(403, "Un code d'accès valide est nécessaire pour créer la synchronisation.", origin);
      if (!RE_ID.test(b.auth || "")) return erreur(400, "Authentification invalide.", origin);
      if (!RE_B64.test(b.salt || "") || b.salt.length !== 24) return erreur(400, "Sel invalide.", origin);
      if (!(await sous_limite(env, "new:" + ip, LIMITES.creation))) return erreur(429, "Trop de créations de compte. Réessayez plus tard.", origin);
      const t = maintenant();
      const r = await env.DB.prepare(
        "INSERT INTO sync (id, auth, salt, iv, ct, version, updated, accessed, size, code_h) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6, ?7, ?8) ON CONFLICT(id) DO NOTHING"
      ).bind(b.id, await sha256hex(b.auth), b.salt, b.iv, b.ct, t, b.ct.length, await codeAbonneH(env, code)).run();
      if (!r.meta || r.meta.changes !== 1) return erreur(409, "Ce compte vient d'être créé ailleurs.", origin, { conflict: true });
      await lierCompte(env, b.id, code);
      return reponse({ version: 1, updated: t }, 200, origin);
    }

    const a = await verifierAuth(env, b.id, b.auth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans 15 minutes.", origin);
    if (a !== "ok") return erreur(401, "Identifiant ou mot de passe incorrect.", origin);
    if (baseVersion !== row.version) return erreur(409, "Une version plus récente existe en ligne.", origin, { conflict: true, version: row.version, updated: row.updated });
    const t = maintenant();
    const r = await env.DB.prepare(
      "UPDATE sync SET iv = ?1, ct = ?2, version = version + 1, updated = ?3, accessed = ?3, size = ?4 WHERE id = ?5 AND version = ?6"
    ).bind(b.iv, b.ct, t, b.ct.length, b.id, row.version).run();
    if (!r.meta || r.meta.changes !== 1) return erreur(409, "Une version plus récente existe en ligne.", origin, { conflict: true });
    // Lien entre le compte et l'abonnement (pour la suppression 6 mois après la fin) : posé dès que le site envoie un code d'abonné
    const ch = await codeAbonneH(env, (request.headers.get("x-jalon-code") || "").trim());
    if (ch && row.code_h !== ch) await env.DB.prepare("UPDATE sync SET code_h = ?1 WHERE id = ?2").bind(ch, b.id).run();
    await lierCompte(env, b.id, (request.headers.get("x-jalon-code") || "").trim());
    return reponse({ version: row.version + 1, updated: t }, 200, origin);
  }

  // Pose (ou remplace) l'enveloppe du code de secours ; si l'e-mail est fourni et correspond au compte, le code est envoyé par e-mail
  if (chemin === "/sync/secours-pose") {
    if (!row) return erreur(404, "Aucun compte pour cet identifiant.", origin);
    const a = await verifierAuth(env, b.id, b.auth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans 15 minutes.", origin);
    if (a !== "ok") return erreur(401, "Identifiant ou mot de passe incorrect.", origin);
    if (!enveloppeValide(b)) return erreur(400, "Code de secours invalide.", origin);
    await env.DB.prepare("UPDATE sync SET r_salt = ?1, r_auth = ?2, r_iv = ?3, r_env = ?4 WHERE id = ?5")
      .bind(b.rsalt, await sha256hex(b.rauth), b.riv, b.renv, b.id).run();
    let envoye = false;
    const email = String(b.email || "").trim().toLowerCase(), code = String(b.code || "");
    if (email && /^[A-Z0-9]{4}(-[A-Z0-9]{4}){4}$/.test(code) && (await sha256hex("jalon-sync-v1|" + email)) === b.id
        && (await sous_limite(env, "mail_r:" + b.id, LIMITES.mail_r)))
      envoye = await envoyerMail(env, { type: "secours", email, code });   // le code n'est jamais enregistré
    return reponse({ ok: true, envoye }, 200, origin);
  }

  // Mot de passe oublié, étape 1 : avec le jeton tiré du code de secours, on récupère l'enveloppe et les données chiffrées
  if (chemin === "/sync/secours-get") {
    if (!row || !row.r_auth) return erreur(404, "Aucun code de secours n'est enregistré pour ce compte.", origin);
    const a = await verifierSecours(env, b.id, b.rauth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans une heure.", origin);
    if (a !== "ok") return erreur(401, "Adresse e-mail ou code de secours incorrect.", origin);
    return reponse({ riv: row.r_iv, renv: row.r_env, iv: row.iv, ct: row.ct, version: row.version }, 200, origin);
  }

  // Mot de passe oublié, étape 2 : nouveau mot de passe (nouveau jeton, nouveau sel, données rechiffrées, nouvelle enveloppe)
  if (chemin === "/sync/secours-reset") {
    if (!row || !row.r_auth) return erreur(404, "Aucun code de secours n'est enregistré pour ce compte.", origin);
    const a = await verifierSecours(env, b.id, b.rauth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans une heure.", origin);
    if (a !== "ok") return erreur(401, "Adresse e-mail ou code de secours incorrect.", origin);
    if (!RE_ID.test(b.auth || "") || !RE_B64.test(b.salt || "") || b.salt.length !== 24) return erreur(400, "Nouveau mot de passe invalide.", origin);
    if (!RE_B64.test(b.iv || "") || b.iv.length !== 16 || !RE_B64.test(b.ct || "") || b.ct.length > MAX_BODY - 2000) return erreur(400, "Bloc invalide.", origin);
    if (!RE_B64.test(b.riv || "") || b.riv.length !== 16 || !RE_B64.test(b.renv || "") || b.renv.length >= 400) return erreur(400, "Enveloppe invalide.", origin);
    if (b.baseVersion !== row.version) return erreur(409, "Vos données ont changé entre-temps. Recommencez.", origin, { conflict: true });
    const t = maintenant();
    const r = await env.DB.prepare(
      "UPDATE sync SET auth = ?1, salt = ?2, iv = ?3, ct = ?4, r_iv = ?5, r_env = ?6, version = version + 1, updated = ?7, accessed = ?7, size = ?8 WHERE id = ?9 AND version = ?10"
    ).bind(await sha256hex(b.auth), b.salt, b.iv, b.ct, b.riv, b.renv, t, b.ct.length, b.id, row.version).run();
    if (!r.meta || r.meta.changes !== 1) return erreur(409, "Vos données ont changé entre-temps. Recommencez.", origin, { conflict: true });
    await env.DB.prepare("DELETE FROM rate WHERE substr(k, 1, ?2) = ?1").bind("echec:" + b.id + ":", ("echec:" + b.id + ":").length).run();   // pas de LIKE : D1 refuse les motifs de plus de 50 octets   // le blocage « mot de passe faux » est levé
    return reponse({ ok: true, version: row.version + 1 }, 200, origin);
  }

  if (chemin === "/sync/delete") {
    if (!row) return reponse({ deleted: false }, 200, origin);
    const a = await verifierAuth(env, b.id, b.auth, row);
    if (a === "bloque") return erreur(429, "Trop d'essais. Réessayez dans 15 minutes.", origin);
    if (a !== "ok") return erreur(401, "Identifiant ou mot de passe incorrect.", origin);
    await env.DB.prepare("DELETE FROM sync WHERE id = ?1").bind(b.id).run();
    return reponse({ deleted: true }, 200, origin);
  }

  return erreur(404, "Route inconnue.", origin);
}

/* ---------- Relais Claude ---------- */
// true si la réponse finale contient un CV (objet JSON avec « cv ») : texte après le dernier résultat d'outil
// Offre Free : la lettre de motivation est retirée de la réponse côté serveur, même si l'IA en a rédigé une
// (la consigne CONSIGNE_FREE ne suffit pas à elle seule : un prompt peut la contourner).
function sansLettre(texte) {
  try {
    const rep = JSON.parse(texte);
    const blocs = Array.isArray(rep && rep.content) ? rep.content : [];
    let dernier = -1;
    blocs.forEach((b, i) => { if (b && /_tool_result$/.test(String(b.type || ""))) dernier = i; });
    const idx = blocs.map((b, i) => i).filter(i => i > dernier && blocs[i] && blocs[i].type === "text");
    const t = idx.map(i => String(blocs[i].text || "")).join("");
    const a = t.indexOf("{"), z = t.lastIndexOf("}");
    if (a < 0 || z <= a) return texte;
    const o = JSON.parse(t.slice(a, z + 1));
    if (!o || typeof o !== "object" || o.lettre == null) return texte;
    o.lettre = null;
    blocs[idx[0]] = { type: "text", text: t.slice(0, a) + JSON.stringify(o) + t.slice(z + 1) };
    rep.content = blocs.filter((b, i) => !idx.slice(1).includes(i));
    return JSON.stringify(rep);
  } catch (e) { return texte; }
}

// Texte final de la réponse (après le dernier résultat d'outil), objet JSON lu ou null
function jsonFinal(rep) {
  const blocs = Array.isArray(rep && rep.content) ? rep.content : [];
  let dernier = -1;
  blocs.forEach((b, i) => { if (b && /_tool_result$/.test(String(b.type || ""))) dernier = i; });
  const t = blocs.slice(dernier + 1).filter(b => b && b.type === "text").map(b => String(b.text || "")).join("");
  const a = t.indexOf("{"), z = t.lastIndexOf("}");
  if (a < 0 || z <= a) return null;
  try { const o = JSON.parse(t.slice(a, z + 1)); return o && typeof o === "object" ? o : null; } catch (e) { return null; }
}
const contientLettre = rep => { const o = jsonFinal(rep); return !!(o && o.lettre && typeof o.lettre === "object"); };

// Consommation d'un code : sur un mois (mois = « 2026-11 ») ou depuis toujours (mois = null). lettres = null si la colonne manque.
async function usage(env, h, mois) {
  const ou = mois ? " WHERE code_h = ?1 AND mois = ?2" : " WHERE code_h = ?1";
  const lie = q => mois ? q.bind(h, mois) : q.bind(h);
  try {
    const u = await lie(env.DB.prepare("SELECT COALESCE(SUM(generations), 0) AS generations, COALESCE(SUM(autres), 0) AS autres, COALESCE(SUM(lettres), 0) AS lettres FROM conso" + ou)).first();
    return { generations: (u && u.generations) || 0, autres: (u && u.autres) || 0, lettres: (u && u.lettres) || 0 };
  } catch (e) {
    const u = await lie(env.DB.prepare("SELECT COALESCE(SUM(generations), 0) AS generations, COALESCE(SUM(autres), 0) AS autres FROM conso" + ou)).first();
    return { generations: (u && u.generations) || 0, autres: (u && u.autres) || 0, lettres: null };
  }
}

function produitUnCV(rep) {
  const blocs = Array.isArray(rep && rep.content) ? rep.content : [];
  let dernier = -1;
  blocs.forEach((b, i) => { if (b && /_tool_result$/.test(String(b.type || ""))) dernier = i; });
  const t = blocs.slice(dernier + 1).filter(b => b && b.type === "text").map(b => String(b.text || "")).join("");
  const a = t.indexOf("{"), z = t.lastIndexOf("}");
  if (a < 0 || z <= a) return false;
  try { const o = JSON.parse(t.slice(a, z + 1)); return !!(o && o.offre_lue !== false && o.cv && typeof o.cv === "object"); }
  catch (e) { return false; }
}

async function relais(request, env, origin) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);

  const code = (request.headers.get("x-jalon-code") || "").trim();
  const acces = await verifierCode(env, code);
  if (!acces) return erreur(401, "Code d'accès refusé.", origin);

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) return erreur(413, "Données trop volumineuses.", origin);

  // Quota par code d'accès (le code est haché : il n'est jamais écrit dans les compteurs)
  const h = await sha256hex("code|" + code);
  if (env.DB) {
    const ok_h = await sous_limite(env, "ch:" + h, LIMITES.code_h);
    const ok_j = await sous_limite(env, "cj:" + h, LIMITES.code_j);
    if (!ok_h || !ok_j) return erreur(429, "Quota atteint pour ce code d'accès. Réessayez plus tard.", origin);
  }

  let recu;
  try {
    const brut = await request.text();
    if (brut.length > MAX_BODY) return erreur(413, "Données trop volumineuses.", origin);
    recu = JSON.parse(brut);
  } catch (e) { return erreur(400, "Requête illisible.", origin); }
  if (!recu || !MODELES.includes(recu.model)) return erreur(400, "Modèle non autorisé.", origin);
  if (!Array.isArray(recu.messages)) return erreur(400, "Requête invalide.", origin);

  // On ne transmet que les champs attendus ; seuls les outils de lecture d'annonce et de recherche web sont autorisés.
  const body = { model: recu.model, messages: recu.messages, max_tokens: Math.min(Number(recu.max_tokens) || 1024, MAX_TOKENS) };
  if (typeof recu.system === "string" || Array.isArray(recu.system)) body.system = recu.system;
  const poids = POIDS_MODELE[body.model] || 1;
  if (Array.isArray(recu.tools)) {
    const tools = [];
    const fetchTool = recu.tools.find(t => t && t.type === "web_fetch_20250910" && t.name === "web_fetch");
    const searchTool = recu.tools.find(t => t && t.type === "web_search_20250305" && t.name === "web_search");
    if (fetchTool) tools.push({ type: "web_fetch_20250910", name: "web_fetch", max_uses: Math.min(Number(fetchTool.max_uses) || 3, 3), max_content_tokens: Math.min(Number(fetchTool.max_content_tokens) || 20000, 20000) });
    if (searchTool) tools.push({ type: "web_search_20250305", name: "web_search", max_uses: Math.min(Number(searchTool.max_uses) || 2, 2) });
    if (tools.length) body.tools = tools;
  }

  // Une place « en cours » par demande, pour les offres à quota (voir prendrePlace) ; rendue à la fin, quoi qu'il arrive
  const quota = quotaDe(acces);
  let enCours = 0;
  if (env.DB && quota) {
    const n = await prendrePlace(env, h);
    if (n > EN_COURS_MAX) {
      await rendrePlace(env, h);
      return erreur(429, "Plusieurs demandes sont déjà en cours sur ce compte. Attendez qu'elles se terminent.", origin);
    }
    enCours = n - 1;                              // demandes lancées avant celle-ci et pas encore terminées
  }
  try {
    return await appelClaude(env, origin, acces, h, recu, body, poids, quota, enCours);
  } finally {
    if (env.DB && quota) await rendrePlace(env, h);
  }
}

async function appelClaude(env, origin, acces, h, recu, body, poids, quota, enCours) {
  // Quota mensuel de l'offre (les demandes encore en cours comptent comme déjà consommées)
  let generation = body.max_tokens > SEUIL_GENERATION;
  const mois = moisCourant();
  // Free : la lettre offerte (quota.lettres) est accordée tant qu'elle n'a pas été utilisée. L'appli indique ce qu'elle demande
  // (champ « jaltio.cible », jamais transmis à Claude) : « lettre » = rédiger la lettre d'un CV déjà fait (ne consomme pas de CV).
  const cible = String((recu.jaltio && recu.jaltio.cible) || "");
  let lettreOK = false, lettreSeule = false;
  if (env.DB && quota) {
    const u0 = await usage(env, h, quota.vie ? null : mois);
    const u = { generations: u0.generations + enCours, autres: u0.autres + enCours, lettres: u0.lettres == null ? null : u0.lettres + enCours };
    const lettresRestantes = (quota.lettres || 0) - (u.lettres == null ? (quota.lettres || 0) : u.lettres);   // colonne absente : lettre refusée
    if (quota.vie) {
      const plus = acces.offre === "free" ? " Passez à Jaltio Essentiel pour continuer : jaltio.fr/forfaits/" : "";
      const nom = acces.offre === "pass" ? "du pass 30 jours" : "de l'offre Free";
      if (generation) {
        lettreOK = lettresRestantes > 0;
        lettreSeule = lettreOK && cible === "lettre";
        if (!lettreSeule && u.generations >= quota.generations)
          return erreur(402, "Vous avez utilisé vos " + quota.generations + " CV " + nom + "." + plus, origin, { quota: true, free: acces.offre === "free", pass: acces.offre === "pass", lettre_offerte: lettreOK });
      }
      if (!generation && u.autres >= quota.autres)
        return erreur(402, "Limite " + nom + " atteinte." + plus, origin, { quota: true, free: acces.offre === "free", pass: acces.offre === "pass" });
    } else {
      if (generation && u.generations >= quota.generations)
        return erreur(402, "Vous avez utilisé vos " + quota.generations + " générations de CV de ce mois. Le compteur repart à zéro le 1er du mois prochain.", origin, { quota: true });
      if (!generation && u.autres >= quota.autres)
        return erreur(402, "Limite mensuelle d'utilisation atteinte. Le compteur repart à zéro le 1er du mois prochain.", origin, { quota: true });
    }
  }
  if (acces.offre === "free" && !lettreOK) {      // pas de lettre en Free une fois la lettre offerte utilisée, ni de prompt système libre
    if (typeof body.system === "string") body.system += CONSIGNE_FREE;
    else if (Array.isArray(body.system)) body.system = body.system.concat([{ type: "text", text: CONSIGNE_FREE.trim() }]);
    else body.system = CONSIGNE_FREE.trim();
  }
  // Mise en cache (07/11/2026) : le prompt système est identique pour tous les utilisateurs, on le garde 5 min
  // (relecture à 10 % du prix). Pour les conversations, les pauses d'outil web et les appels avec outils,
  // la mise en cache automatique garde aussi le début de l'échange (annonce lue, parcours) d'un passage à l'autre.
  if (typeof body.system === "string" && body.system) body.system = [{ type: "text", text: body.system }];
  if (Array.isArray(body.system) && body.system.length) {
    const dernier = body.system[body.system.length - 1];
    if (dernier && dernier.type === "text") body.system[body.system.length - 1] = { ...dernier, cache_control: { type: "ephemeral" } };
  }
  if (body.tools || body.messages.length > 1) body.cache_control = { type: "ephemeral" };

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": env.ANTHROPIC_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
  let texte = await res.text();
  if (acces.offre === "free" && res.ok && !lettreOK) texte = sansLettre(texte);

  // Consommation réelle (jetons, recherches web) par code et par mois : sert au quota et au calcul du coût
  if (env.DB && res.ok) {
    try {
      const rep = JSON.parse(texte) || {};
      const u = rep.usage || {};
      // Une génération n'est décomptée que si un CV a réellement été produit : une pause de l'outil web (pause_turn,
      // la suite est décomptée) ou une annonce illisible depuis son lien (« offre_lue » : false) passent en « autres ».
      if (generation && (rep.stop_reason === "pause_turn" || !produitUnCV(rep))) generation = false;
      // Jetons pondérés par leur prix (écriture en cache × 1,25, lecture × 0,1, Haiku × 0,05) : équivalent Sonnet
      const entree = Math.round(((u.input_tokens || 0) + 1.25 * (u.cache_creation_input_tokens || 0) + 0.1 * (u.cache_read_input_tokens || 0)) * poids);
      const recherches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
      // Lettre offerte (Free) : consommée dès qu'une lettre sort ; une demande « lettre seule » consomme la lettre et pas de CV,
      // même si la réponse n'en contient pas (sinon une demande « lettre » répétée donnerait des CV sans limite).
      let lettre = 0;
      if (lettreOK && generation) {
        lettre = (lettreSeule || contientLettre(rep)) ? 1 : 0;
        if (lettreSeule) generation = false;
      }
      const sortie = Math.round((u.output_tokens || 0) * poids);
      const vals = [h, mois, acces.offre, generation ? 1 : 0, generation || lettre ? 0 : 1, entree, sortie, recherches];
      try {
        await env.DB.prepare(
          "INSERT INTO conso (code_h, mois, offre, generations, autres, tokens_in, tokens_out, recherches, lettres) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) " +
          "ON CONFLICT(code_h, mois) DO UPDATE SET generations = generations + excluded.generations, autres = autres + excluded.autres, " +
          "tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out, recherches = recherches + excluded.recherches, lettres = lettres + excluded.lettres"
        ).bind(...vals, lettre).run();
      } catch (e) {                                   // colonne lettres absente (migration du 27/11 pas encore faite)
        await env.DB.prepare(
          "INSERT INTO conso (code_h, mois, offre, generations, autres, tokens_in, tokens_out, recherches) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) " +
          "ON CONFLICT(code_h, mois) DO UPDATE SET generations = generations + excluded.generations, autres = autres + excluded.autres, " +
          "tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out, recherches = recherches + excluded.recherches"
        ).bind(...vals).run();
      }
    } catch (e) { /* le comptage ne doit jamais bloquer la réponse */ }
  }

  return new Response(texte, {
    status: res.status,
    headers: { "content-type": "application/json", ...cors(origin) },
  });
}

/* ---------- Paiement Stripe ---------- */
const idStripe = v => (typeof v === "string" ? v : (v && typeof v.id === "string" ? v.id : null));

// Identifiants des coupons appliqués à une session (lus sur la session, sinon sur l'abonnement créé)
async function couponsSession(env, s) {
  const ids = [];
  const lire = d => { if (!d) return; const c = d.coupon || (d.source && d.source.coupon); const id = idStripe(c); if (id) ids.push(id); };
  (Array.isArray(s.discounts) ? s.discounts : []).forEach(lire);
  const sub = idStripe(s.subscription);
  if (!ids.length && sub && env.STRIPE_KEY) {
    try {
      const r = await stripe(env, "GET", "/v1/subscriptions/" + encodeURIComponent(sub) + "?expand[]=discounts");
      if (r.ok && r.d) { (Array.isArray(r.d.discounts) ? r.d.discounts : []).forEach(lire); lire(r.d.discount); }
    } catch (e) { /* en cas d'échec : offre par défaut */ }
  }
  return ids;
}

// Enregistre une session de paiement payée et renvoie son code d'accès (toujours le même pour une même session)
// Pass 30 jours : paiement unique (mode « payment ») passé par le lien de paiement PASS_LIEN, et rien d'autre
const estPass = (env, s) => !!(s && s.mode === "payment" && env.PASS_LIEN && idStripe(s.payment_link) === env.PASS_LIEN);
async function enregistrerSession(env, s) {
  const pass = estPass(env, s);
  const paye = s && (s.mode === "subscription" || pass) && s.status === "complete" &&
    (s.payment_status === "paid" || (!pass && s.payment_status === "no_payment_required"));
  if (!paye || typeof s.id !== "string") return null;
  // Preuve d'acceptation : versions des CGV et de la politique + horodatage, transmis par la page d'inscription
  const accepte = /^[A-Za-z0-9_-]{1,200}$/.test(s.client_reference_id || "") ? s.client_reference_id : null;
  const offre = pass ? "pass" : (await couponsSession(env, s)).includes(COUPON_OFFERT) ? "offert" : OFFRE_PAR_DEFAUT;
  const t = maintenant();
  await env.DB.prepare(
    "INSERT INTO abonnes (code, session, client, abonnement, offre, actif, cree, accepte, fin) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8) " +
    "ON CONFLICT(session) DO UPDATE SET client = COALESCE(excluded.client, client), abonnement = COALESCE(excluded.abonnement, abonnement), accepte = COALESCE(excluded.accepte, accepte)"
  ).bind(nouveauCode(), s.id, idStripe(s.customer), idStripe(s.subscription), offre, t, accepte, pass ? t + PASS_JOURS * 864e5 : null).run();
  const row = await env.DB.prepare("SELECT code FROM abonnes WHERE session = ?1").bind(s.id).first();
  return row ? row.code : null;
}

// Envoie un e-mail client via le workflow n8n « [JLT] 05 » : bienvenue (code + CGV et politique en PDF),
// resiliation (date d'effet), avertissement (suppression dans 7 jours). Renvoie true si l'envoi a réussi.
const dateFr = ms => new Date(ms).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
async function envoyerMail(env, donnees, url) {
  if (!env.MAIL_SECRET || !donnees || !donnees.email) return false;
  try {
    const r = await fetch(url || env.MAILS_WEBHOOK || MAILS_DEFAUT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-jaltio-secret": env.MAIL_SECRET },
      body: JSON.stringify(donnees),
      signal: AbortSignal.timeout(20000),
    });
    return r.ok;
  } catch (e) { return false; }
}
const envoyerMailFree = (env, donnees) => envoyerMail(env, donnees, env.MAILS_FREE_WEBHOOK || MAILS_FREE_DEFAUT);

// Code de validation à 6 chiffres envoyé par mail après le paiement : calculé à partir de la session (rien à stocker).
// Le code d'accès « jal-… » reste interne : il n'est remis à l'appli qu'après saisie de ce code.
async function codeValidation(env, session) {
  const h = await hmacHex(String(env.STRIPE_WEBHOOK_SECRET || env.MAIL_SECRET || "") + "|validation", "otp|" + session);
  return String(parseInt(h.slice(0, 12), 16) % 1000000).padStart(6, "0");
}
async function mailBienvenue(env, session, email) {
  const code = await codeValidation(env, session), lien = "https://jaltio.fr/?paye=" + session;
  if (estFree(session)) return envoyerMailFree(env, { type: "bienvenue_free", email, code, lien });
  const p = await env.DB.prepare("SELECT offre, fin FROM abonnes WHERE session = ?1").bind(session).first();
  if (p && p.offre === "pass")
    return envoyerMail(env, { type: "bienvenue_pass", email, code, lien, fin: dateFr(p.fin), cv: QUOTAS.pass.generations, demandes: QUOTAS.pass.autres });
  return envoyerMail(env, { type: "bienvenue", email, code, lien });
}

// Envoie le mail de bienvenue (code de validation + CGV et politique) une seule fois par paiement. Renvoie false si l'envoi a échoué.
async function envoyerCode(env, session, email) {
  if (!env.MAIL_SECRET || !email) return true;
  const pris = await env.DB.prepare("UPDATE abonnes SET envoye = 1 WHERE session = ?1 AND envoye = 0").bind(session).run();
  if (!pris.meta || pris.meta.changes !== 1) return true;       // déjà envoyé (ou en cours d'envoi ailleurs)
  if (await mailBienvenue(env, session, email)) return true;
  await env.DB.prepare("UPDATE abonnes SET envoye = 0 WHERE session = ?1").bind(session).run();
  return false;
}

/* ---------- Appels à l'API Stripe (clé restreinte) ---------- */
async function stripe(env, methode, chemin, form) {
  const res = await fetch((env.STRIPE_API || "https://api.stripe.com") + chemin, {
    method: methode,
    headers: { "Authorization": "Bearer " + env.STRIPE_KEY, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  let d = null; try { d = await res.json(); } catch (e) {}
  return { ok: res.ok, status: res.status, d };
}
// Fin de la période payée d'un abonnement (champ déplacé dans les éléments de l'abonnement depuis l'API 2025-03)
const finPeriode = sub => {
  const s = (sub && (sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end))) || 0;
  return s ? s * 1000 : null;
};
async function emailClient(env, client) {
  if (!client) return "";
  const r = await stripe(env, "GET", "/v1/customers/" + encodeURIComponent(client));
  return (r.ok && r.d && typeof r.d.email === "string") ? r.d.email : "";
}

// Lit l'abonnement lié à un code d'accès (en-tête x-jalon-code)
async function abonnementDuCode(request, env, origin) {
  if (request.method !== "POST") return { err: erreur(405, "Méthode non autorisée.", origin) };
  if (!env.DB) return { err: erreur(503, "Service non configuré.", origin) };
  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  if (!(await sous_limite(env, "abo:" + ip, LIMITES.compte_abo))) return { err: erreur(429, "Trop de demandes. Patientez quelques minutes.", origin) };
  const code = (request.headers.get("x-jalon-code") || "").trim();
  const codes = String(env.CODES || "").split(",").map(c => c.trim()).filter(Boolean);
  if (code && codes.includes(code)) return { testeur: true };
  if (!/^jal-[a-z0-9]{4}-[a-z0-9]{4}$/.test(code)) return { err: erreur(401, "Code d'accès manquant ou invalide.", origin) };
  const row = await env.DB.prepare("SELECT code, client, abonnement, offre, actif, fin, cree FROM abonnes WHERE code = ?1").bind(code).first();
  if (!row) return { err: erreur(404, "Aucun abonnement ne correspond à ce code.", origin) };
  return { row };
}

// État de l'abonnement, pour la page Mon compte
async function statutAbonnement(request, env, origin) {
  const a = await abonnementDuCode(request, env, origin);
  if (a.err) return a.err;
  if (a.testeur) return reponse({ offre: "testeur", actif: true }, 200, origin);
  const r = a.row;
  if (r.offre === "free" || r.offre === "pass") {
    const q = quotaDe(r), u = await usage(env, await sha256hex("code|" + r.code), null);
    const d = { offre: r.offre, actif: r.actif === 1, cv_utilises: u.generations, cv_total: q.generations, autres_utilises: u.autres, autres_total: q.autres };
    if (q.lettres) { d.lettres_total = q.lettres; d.lettres_utilisees = u.lettres == null ? q.lettres : u.lettres; }
    if (r.offre === "free" && Number(r.cree) < FREE_LETTRE && maintenant() < FREE_FIN_PREAVIS) d.changement = FREE_FIN_PREAVIS;   // date de passage à 3 CV + 1 lettre
    if (r.offre === "pass") { d.fin = r.fin || null; if (!(Number(r.fin) > maintenant())) d.actif = false; }
    return reponse(d, 200, origin);
  }
  return reponse({ offre: r.offre, actif: r.actif === 1, fin: r.fin || null, resiliation_prevue: r.actif === 1 && !!r.fin }, 200, origin);
}

// Résiliation depuis le site : fin de l'abonnement à la fin de la période payée, confirmation par e-mail
async function resilierAbonnement(request, env, origin, ctx) {
  const a = await abonnementDuCode(request, env, origin);
  if (a.err) return a.err;
  if (a.testeur) return erreur(400, "Ce code de test n'est lié à aucun abonnement payant.", origin);
  const r = a.row;
  if (r.offre === "free") return erreur(400, "L'offre Free est gratuite : il n'y a aucun abonnement à résilier. Pour effacer vos données, utilisez « Supprimer mes données en ligne » dans Mon compte.", origin);
  if (r.offre === "pass") return erreur(400, "Le pass 30 jours est un paiement unique : il s'arrête tout seul le " + dateFr(r.fin) + ", rien n'est à résilier.", origin);
  if (!env.STRIPE_KEY || !r.abonnement) return erreur(503, "La résiliation en ligne n'est pas disponible pour l'instant. Écrivez à contact@jaltio.fr.", origin);
  if (r.actif !== 1) return reponse({ deja: true, fin: r.fin || null, actif: false }, 200, origin);
  if (r.fin) return reponse({ deja: true, fin: r.fin, actif: true }, 200, origin);
  const s = await stripe(env, "POST", "/v1/subscriptions/" + encodeURIComponent(r.abonnement), { cancel_at_period_end: "true" });
  if (!s.ok) return erreur(502, "Stripe n'a pas pu enregistrer la résiliation. Réessayez dans une minute ou écrivez à contact@jaltio.fr.", origin);
  const fin = finPeriode(s.d) || maintenant();
  await env.DB.prepare("UPDATE abonnes SET fin = ?1 WHERE code = ?2").bind(fin, r.code).run();
  const envoi = (async () => {
    const email = await emailClient(env, idStripe(s.d.customer) || r.client);
    if (email) await envoyerMail(env, { type: "resiliation", email, date: dateFr(fin) });
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(envoi); else await envoi;
  return reponse({ ok: true, fin, actif: true }, 200, origin);
}
// Rétractation en ligne (art. L221-21 du Code de la consommation, en vigueur depuis le 19/06/2026) :
// la déclaration est enregistrée, un accusé de réception part aussitôt par e-mail (support durable)
// et Maxence est prévenu pour vérifier le délai de 14 jours et rembourser dans Stripe.
async function retractation(request, env, origin, ctx) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  if (!env.DB) return erreur(503, "Service non configuré. Écrivez à contact@jaltio.fr.", origin);
  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  if (!(await sous_limite(env, "rt:" + ip, LIMITES.retract))) return erreur(429, "Trop de demandes. Patientez quelques minutes ou écrivez à contact@jaltio.fr.", origin);
  let d = {};
  try { d = JSON.parse((await request.text()).slice(0, 5000)) || {}; } catch (e) { return erreur(400, "Requête illisible.", origin); }
  const nom = String(d.nom || "").trim().slice(0, 120);
  const email = String(d.email || "").trim().toLowerCase().slice(0, 200);
  const offre = String(d.offre || "").trim().slice(0, 60);
  const souscription = String(d.souscription || "").trim().slice(0, 20);
  const message = String(d.message || "").trim().slice(0, 1000);
  if (String(d.site || "")) return reponse({ ok: true }, 200, origin);          // champ piège rempli : robot
  if (!nom || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return erreur(400, "Indiquez votre nom et l'adresse e-mail utilisée pour l'abonnement.", origin);
  const t = maintenant();
  const ref = "R-" + new Date(t).toISOString().slice(0, 10).replace(/-/g, "") + "-" + (await sha256hex("rt|" + email + "|" + t)).slice(0, 6).toUpperCase();
  await env.DB.prepare("INSERT INTO retractations (ref, cree, nom, email, offre, souscription, message, ip_h) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
    .bind(ref, t, nom, email, offre, souscription, message, ip).run();
  const date = new Date(t).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris" });
  const envoi = (async () => {
    await envoyerMail(env, { type: "retractation", email, nom, ref, date, offre });
    await envoyerMail(env, { type: "retractation_admin", email: "contact@jaltio.fr", client: email, nom, ref, date, offre, souscription, message });
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(envoi); else await envoi;
  return reponse({ ok: true, ref, date }, 200, origin);
}

const emailSession = s => (s && ((s.customer_details && s.customer_details.email) || s.customer_email)) || "";

const masquer = m => { const [u, d] = String(m).split("@"); return d ? u.slice(0, 1) + "•••@" + d : ""; };
async function lireSession(env, session) {
  const res = await fetch((env.STRIPE_API || "https://api.stripe.com") + "/v1/checkout/sessions/" + session, {
    headers: { "Authorization": "Bearer " + env.STRIPE_KEY },
  });
  if (res.status === 404) return { statut: 404 };
  if (!res.ok) return { statut: 502 };
  return { statut: 200, s: await res.json() };
}

// Appelée par le site au retour du paiement (jaltio.fr/?paye=cs_…) : enregistre le paiement, envoie le code
// de validation par mail et renvoie l'adresse masquée. Ne renvoie JAMAIS le code d'accès.
async function codeApresPaiement(request, env, origin, ctx) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  if (!env.DB) return erreur(503, "Le service n'est pas encore configuré côté serveur.", origin);
  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  let b; try { b = await request.json(); } catch (e) { return erreur(400, "Requête illisible.", origin); }
  const session = String((b && b.session) || "");
  if (estFree(session)) {                     // inscription Free : pas de Stripe, le mail est déjà parti à l'inscription
    if (!(await sous_limite(env, "pay:" + ip, LIMITES.paiement))) return erreur(429, "Trop de demandes. Patientez une minute.", origin);
    const g = await env.DB.prepare("SELECT email FROM gratuits WHERE session = ?1").bind(session).first();
    if (!g) return erreur(404, "Inscription introuvable. Recommencez depuis jaltio.fr/inscription/?offre=free", origin);
    return reponse({ email: masquer(g.email || ""), free: true }, 200, origin);
  }
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(session)) return erreur(400, "Référence de paiement invalide.", origin);
  if (!env.STRIPE_KEY) return erreur(503, "Le paiement n'est pas encore configuré côté serveur.", origin);
  if (!(await sous_limite(env, "pay:" + ip, LIMITES.paiement))) return erreur(429, "Trop de demandes. Patientez une minute.", origin);

  const l = await lireSession(env, session);
  if (l.statut === 404) return erreur(404, "Paiement introuvable.", origin);
  if (l.statut !== 200) return erreur(502, "Stripe ne répond pas. Réessayez dans une minute.", origin);
  const code = await enregistrerSession(env, l.s);
  if (!code) return erreur(409, "Le paiement n'est pas encore confirmé. Réessayez dans une minute.", origin, { attente: true });
  const envoi = envoyerCode(env, session, emailSession(l.s));
  if (ctx && ctx.waitUntil) ctx.waitUntil(envoi); else await envoi;
  return reponse({ email: masquer(emailSession(l.s)) }, 200, origin);
}

// Saisie du code de validation reçu par mail ({ session, otp }) → code d'accès ; ou renvoi du mail ({ session, renvoyer: true })
async function validerPaiement(request, env, origin) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  if (!env.DB) return erreur(503, "Le service n'est pas encore configuré côté serveur.", origin);
  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  if (!(await sous_limite(env, "otpip:" + ip, LIMITES.otp_ip))) return erreur(429, "Trop d'essais. Patientez une heure.", origin);
  let b; try { b = await request.json(); } catch (e) { return erreur(400, "Requête illisible.", origin); }
  const session = String((b && b.session) || "");
  if (!estFree(session) && !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(session)) return erreur(400, "Référence de paiement invalide.", origin);
  const row = await env.DB.prepare("SELECT code FROM abonnes WHERE session = ?1").bind(session).first();
  if (!row) return erreur(409, "Le paiement n'est pas encore confirmé. Réessayez dans une minute.", origin, { attente: true });

  if (b.renvoyer === true) {
    if (!(await sous_limite(env, "renvoi:" + session, LIMITES.renvoi))) return erreur(429, "Le code a déjà été renvoyé plusieurs fois. Vérifiez vos courriers indésirables, ou réessayez dans une heure.", origin);
    let email = "";
    if (estFree(session)) {
      const g = await env.DB.prepare("SELECT email FROM gratuits WHERE session = ?1").bind(session).first();
      email = (g && g.email) || "";
    } else {
      const l = await lireSession(env, session);
      if (l.statut !== 200) return erreur(502, "Stripe ne répond pas. Réessayez dans une minute.", origin);
      email = emailSession(l.s);
    }
    if (!email || !(await mailBienvenue(env, session, email))) return erreur(502, "Envoi du mail impossible pour l'instant. Réessayez dans quelques minutes.", origin);
    return reponse({ envoye: true, email: masquer(email) }, 200, origin);
  }

  if (!(await sous_limite(env, "otp:" + session, LIMITES.otp))) return erreur(429, "Trop d'essais. Demandez un nouvel envoi dans une heure, ou écrivez à contact@jaltio.fr.", origin);
  if (!(await sous_limite(env, "otpj:" + session, LIMITES.otp_j))) return erreur(429, "Trop d'essais aujourd'hui. Réessayez demain, ou écrivez à contact@jaltio.fr.", origin);
  const otp = String(b.otp || "").replace(/\D/g, "");
  if (otp.length !== 6 || !egal(otp, await codeValidation(env, session))) return erreur(401, "Code incorrect. Vérifiez les 6 chiffres reçus par mail.", origin);
  return reponse({ code: row.code }, 200, origin);
}

/* ---------- Offre Free : inscription sans paiement ---------- */
// Session interne « fr_… » (24 caractères aléatoires) : sert au lien du mail et au code à 6 chiffres, comme une session Stripe.
const estFree = s => /^fr_[A-Za-z0-9]{24}$/.test(String(s || ""));
function nouvelleSessionFree() {
  const alpha = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789", r = crypto.getRandomValues(new Uint8Array(24));
  return "fr_" + [...r].map(x => alpha[x % alpha.length]).join("");
}
// Adresses jetables les plus courantes (liste courte, à compléter si des abus apparaissent)
const JETABLES = new Set(("yopmail.com yopmail.fr yopmail.net cool.fr.nf jetable.fr.nf courriel.fr.nf moncourrier.fr.nf monemail.fr.nf monmail.fr.nf " +
  "mailinator.com guerrillamail.com guerrillamail.net guerrillamail.org guerrillamailblock.com sharklasers.com grr.la spam4.me " +
  "10minutemail.com 10minutemail.net 20minutemail.com temp-mail.org tempmail.com tempmail.net tempmailo.com tempr.email " +
  "throwawaymail.com trashmail.com trashmail.net trashmail.de mailnesia.com maildrop.cc dispostable.com getnada.com nada.email " +
  "mohmal.com emailondeck.com fakeinbox.com mintemail.com mytemp.email tmail.ws tmpmail.org tmpmail.net mail.tm " +
  "jetable.org jetable.com spambox.us spamgourmet.com mailcatch.com burnermail.io emailfake.com fakemail.net " +
  "inboxkitten.com mailpoof.com discard.email luxusmail.org minuteinbox.com moakt.com tempinbox.com 33mail.com").split(" "));
// Fautes de frappe courantes sur les grands fournisseurs : le code partirait vers une boîte qui n'existe pas
const FAUTES = { "gmail.fr": "gmail.com", "gmail.con": "gmail.com", "gmail.co": "gmail.com", "gmial.com": "gmail.com", "gmai.com": "gmail.com",
  "gmal.com": "gmail.com", "gamil.com": "gmail.com", "gnail.com": "gmail.com", "gmail.cm": "gmail.com", "hotmail.con": "hotmail.com", "hotmal.fr": "hotmail.fr",
  "hotmial.fr": "hotmail.fr", "homail.fr": "hotmail.fr", "outlok.fr": "outlook.fr", "outloo.fr": "outlook.fr", "yahoo.con": "yahoo.com",
  "wanado.fr": "wanadoo.fr", "lapost.net": "laposte.net", "laposte.ne": "laposte.net" };   // pas orange.com, laposte.fr… : vraies adresses d'entreprise
// Adresse normalisée pour repérer les doublons : « prenom+jaltio@x » = « prenom@x » ; points ignorés chez Gmail
function emailCanon(m) {
  let [u, d] = m.split("@");
  u = u.split("+")[0];
  if (d === "gmail.com" || d === "googlemail.com") { d = "gmail.com"; u = u.replace(/\./g, ""); }
  return u + "@" + d;
}
// { email, accepte } → crée le compte Free (une fois par adresse) et envoie le code à 6 chiffres ; renvoie { session, email masqué }.
// Adresse déjà inscrite en Free : renvoie le même compte (nouvel appareil, mail perdu) avec un nouvel envoi du code.
async function inscriptionFree(request, env, origin, ctx) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  if (!env.DB) return erreur(503, "Le service n'est pas encore configuré côté serveur.", origin);
  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  if (!(await sous_limite(env, "frh:" + ip, LIMITES.free_ip_h))) return erreur(429, "Trop de demandes depuis votre connexion. Réessayez dans une heure.", origin);
  let b; try { b = await request.json(); } catch (e) { return erreur(400, "Requête illisible.", origin); }
  const email = String((b && b.email) || "").trim().toLowerCase();
  if (email.length > 120 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email)) return erreur(400, "Cette adresse e-mail ne semble pas valide.", origin);
  const domaine = email.split("@")[1];
  if (JETABLES.has(domaine)) return erreur(400, "Les adresses e-mail temporaires ne sont pas acceptées. Utilisez votre adresse habituelle.", origin);
  if (FAUTES[domaine]) return erreur(400, "Vérifiez votre adresse : vouliez-vous écrire " + email.split("@")[0] + "@" + FAUTES[domaine] + " ? (« " + domaine + " » ne reçoit pas d'e-mails)", origin);
  const accepte = /^[A-Za-z0-9_-]{1,200}$/.test(String((b && b.accepte) || "")) ? b.accepte : null;
  if (!accepte) return erreur(400, "Acceptez les conditions générales et la politique de confidentialité pour continuer.", origin);
  const emailH = await sha256hex("free|" + emailCanon(email));

  let g = await env.DB.prepare("SELECT session, email FROM gratuits WHERE email_h = ?1").bind(emailH).first();
  if (g) {                                       // déjà inscrit : renvoi du code (limité par compte)
    if (!(await sous_limite(env, "renvoi:" + g.session, LIMITES.renvoi)))
      return erreur(429, "Le code a déjà été envoyé plusieurs fois. Vérifiez vos courriers indésirables, ou réessayez dans une heure.", origin);
    // Le code part toujours à l'adresse d'origine : une variante saisie plus tard (« prenom+x@… », points Gmail) ne la remplace pas,
    // sinon quelqu'un pourrait faire envoyer le code d'un compte existant vers une autre boîte. L'adresse saisie ne sert que si
    // l'adresse d'origine a été effacée (12 mois sans connexion).
    if (!g.email) await env.DB.prepare("UPDATE gratuits SET email = ?1 WHERE email_h = ?2 AND email IS NULL").bind(email, emailH).run();
  } else {
    if (!(await sous_limite(env, "fr:" + ip, LIMITES.free_ip))) return erreur(429, "Trop d'inscriptions depuis votre connexion aujourd'hui. Réessayez demain.", origin);
    if (!(await sous_limite(env, "frjour", LIMITES.free_jour))) return erreur(503, "Les inscriptions gratuites sont complètes pour aujourd'hui. Réessayez demain, ou choisissez l'offre Essentiel.", origin);
    const session = nouvelleSessionFree(), t = maintenant();
    const r = await env.DB.prepare("INSERT INTO gratuits (email_h, session, email, cree) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(email_h) DO NOTHING")
      .bind(emailH, session, email, t).run();
    if (r.meta && r.meta.changes === 1)
      await env.DB.prepare("INSERT INTO abonnes (code, session, offre, actif, cree, envoye, accepte) VALUES (?1, ?2, 'free', 1, ?3, 1, ?4)")
        .bind(nouveauCode(), session, t, accepte).run();
    g = await env.DB.prepare("SELECT session, email FROM gratuits WHERE email_h = ?1").bind(emailH).first();
  }
  if (!g) return erreur(500, "Inscription impossible pour l'instant. Réessayez dans un instant.", origin);
  const destinataire = g.email || email;
  if (!(await mailBienvenue(env, g.session, destinataire))) return erreur(502, "Envoi du mail impossible pour l'instant. Réessayez dans quelques minutes.", origin);
  return reponse({ session: g.session, email: masquer(destinataire) }, 200, origin);
}

// Webhook Stripe (signature vérifiée) : enregistre les paiements et coupe les codes des abonnements terminés
async function webhookStripe(request, env) {
  const json = (obj, status) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  if (request.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  if (!env.DB || !env.STRIPE_WEBHOOK_SECRET) return json({ error: "Non configuré." }, 503);
  const brut = await request.text();
  if (brut.length > 500000) return json({ error: "Trop volumineux." }, 413);

  let t = "";
  const v1 = [];
  for (const morceau of (request.headers.get("Stripe-Signature") || "").split(",")) {
    const i = morceau.indexOf("="), k = morceau.slice(0, i).trim(), v = morceau.slice(i + 1).trim();
    if (k === "t") t = v; else if (k === "v1") v1.push(v);
  }
  if (!/^\d+$/.test(t) || !v1.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return json({ error: "Signature invalide." }, 400);
  const attendu = await hmacHex(env.STRIPE_WEBHOOK_SECRET, t + "." + brut);
  if (!v1.some(s => egal(s, attendu))) return json({ error: "Signature invalide." }, 400);

  let ev; try { ev = JSON.parse(brut); } catch (e) { return json({ error: "Illisible." }, 400); }
  const o0 = (ev && ev.data && ev.data.object) || {};
  if (ev.type === "checkout.session.completed") {
    const code = await enregistrerSession(env, o0);
    if (code && !(await envoyerCode(env, o0.id, emailSession(o0))))
      return json({ error: "Envoi de l'e-mail impossible pour l'instant." }, 500);   // Stripe renverra l'événement plus tard
  } else if (ev.type === "customer.subscription.updated" || ev.type === "customer.subscription.deleted") {
    // Stripe ne garantit pas l'ordre des événements : un ancien « updated (active) » arrivé après un « deleted » rouvrirait l'accès.
    // On relit donc l'état actuel de l'abonnement chez Stripe (02/12/2026) ; en cas d'échec, on garde le contenu de l'événement.
    let o = o0;
    if (env.STRIPE_KEY && typeof o0.id === "string") {
      try { const r = await stripe(env, "GET", "/v1/subscriptions/" + encodeURIComponent(o0.id)); if (r.ok && r.d && r.d.id === o0.id) o = r.d; } catch (e) {}
    }
    // past_due : Stripe retente le prélèvement, on laisse l'accès pendant les relances
    const actif = ["active", "trialing", "past_due"].includes(o.status) && !(ev.type === "customer.subscription.deleted" && o === o0) ? 1 : 0;
    // fin = date de fin d'accès : prévue (résiliation en fin de période), réelle (abonnement terminé), ou vide (abonnement en cours)
    let fin = null;
    if (!actif) fin = (o.ended_at || o.canceled_at || Math.floor(Date.now() / 1000)) * 1000;
    else if (o.cancel_at_period_end) fin = finPeriode(o) || (o.cancel_at ? o.cancel_at * 1000 : null);
    else if (o.cancel_at) fin = o.cancel_at * 1000;
    if (typeof o.id === "string") await env.DB.prepare("UPDATE abonnes SET actif = ?1, fin = ?2, averti = CASE WHEN ?1 = 1 THEN 0 ELSE averti END WHERE abonnement = ?3").bind(actif, fin, o.id).run();
  }
  return json({ received: true }, 200);
}

// ── Recherche d'offres d'emploi (Careerjet / Optioncarrière) ────────────────────────────────────────────
// L'API Careerjet exige une adresse IP serveur fixe : un Worker n'en a pas. Le relais vérifie le code d'accès
// et les limites, puis transmet la demande au workflow n8n « [JLT] 26 » (VPS à IP fixe déclarée chez Careerjet),
// avec l'adresse IP et le navigateur de l'utilisateur, exigés par Careerjet à chaque appel.
// Ouvert à toutes les offres (Free comprise) ; ne consomme aucun quota IA (aucun appel à Claude).
async function rechercheOffres(request, env, origin) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  const code = (request.headers.get("x-jalon-code") || "").trim();
  const acces = await verifierCode(env, code);
  if (!acces) return erreur(401, "Code d'accès refusé.", origin);
  if (!env.MAIL_SECRET) return erreur(503, "La recherche d'offres n'est pas encore configurée.", origin);
  if (Number(request.headers.get("content-length") || 0) > 4000) return erreur(413, "Requête trop volumineuse.", origin);

  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (env.DB) {
    const h = await sha256hex("code|" + code), iph = await sha256hex("ip|" + ip);
    const ok = await sous_limite(env, "of:" + h, LIMITES.offres) && await sous_limite(env, "oi:" + iph, LIMITES.offres_ip);
    if (!ok) return erreur(429, "Trop de recherches d'offres en peu de temps. Réessayez dans quelques minutes.", origin);
  }

  let b;
  try { b = await request.json(); } catch (e) { return erreur(400, "Requête illisible.", origin); }
  const txt = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
  const demande = {
    mots: txt(b && b.mots, 100), lieu: txt(b && b.lieu, 80),
    rayon: Math.min(Math.max(parseInt(b && b.rayon, 10) || 20, 1), 100), contrat: txt(b && b.contrat, 1), temps: txt(b && b.temps, 1),
    page: Math.min(Math.max(parseInt(b && b.page, 10) || 1, 1), 10), tri: b && b.tri === "date" ? "date" : "pertinence",
    user_ip: ip, user_agent: txt(request.headers.get("User-Agent"), 400),
  };
  if (!demande.mots && !demande.lieu) return erreur(400, "Indiquez un métier, des mots-clés ou une ville.", origin);

  let res;
  try {
    res = await fetch(env.OFFRES_WEBHOOK || OFFRES_DEFAUT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-jaltio-secret": env.MAIL_SECRET },
      body: JSON.stringify(demande),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) { return erreur(502, "La recherche d'offres ne répond pas. Réessayez dans un instant.", origin); }
  let r = null;
  try { r = await res.json(); } catch (e) {}
  if (!res.ok || !r || r.erreur || !Array.isArray(r.offres)) return erreur(502, "La recherche d'offres a échoué. Réessayez dans un instant.", origin);
  return reponse({ offres: r.offres.slice(0, 20), total: r.total || 0, pages: r.pages || 0, lieux: Array.isArray(r.lieux) ? r.lieux : undefined }, 200, origin);
}

/* ---------- Console d'administration (lecture seule) ---------- */
// Mot de passe dans le secret ADMIN_MOT_DE_PASSE ; 5 essais faux par quart d'heure et par adresse. Ne modifie jamais rien.
async function console_(request, env, origin) {
  if (request.method !== "POST") return erreur(405, "Méthode non autorisée.", origin);
  if (!env.DB || !env.ADMIN_MOT_DE_PASSE || String(env.ADMIN_MOT_DE_PASSE).length < 16) return erreur(503, "Console non configurée (secret ADMIN_MOT_DE_PASSE).", origin);
  const ip = await sha256hex("ip|" + (request.headers.get("CF-Connecting-IP") || "?"));
  const [max, fenetre] = LIMITES.admin;
  if ((await lire(env, "adm:" + ip, fenetre)) >= max) return erreur(429, "Trop d'essais. Réessayez dans 15 minutes.", origin);
  const mdp = String(request.headers.get("x-jaltio-admin") || "");
  if (!egal(await sha256hex("adm|" + mdp), await sha256hex("adm|" + env.ADMIN_MOT_DE_PASSE))) {
    await compter(env, "adm:" + ip, fenetre);
    return erreur(401, "Mot de passe incorrect.", origin);
  }
  const tout = async (q, ...a) => { try { return ((await env.DB.prepare(q).bind(...a).all()).results) || []; } catch (e) { return []; } };
  const abonnes = await tout(
    "SELECT a.code, a.offre, a.actif, a.cree, a.fin, a.client, a.compte, a.accepte, g.email FROM abonnes a LEFT JOIN gratuits g ON g.session = a.session ORDER BY a.cree DESC LIMIT 2000");
  const conso = await tout("SELECT code_h, mois, offre, generations, autres, tokens_in, tokens_out, recherches FROM conso");
  const cout = c => (c.tokens_in * 2 + c.tokens_out * 10) / 1e6 + c.recherches * 0.01;   // dollars
  const parCode = {};
  for (const c of conso) {
    const p = parCode[c.code_h] || (parCode[c.code_h] = { cv: 0, appels: 0, usd: 0 });
    p.cv += c.generations; p.appels += c.autres; p.usd += cout(c);
  }
  const comptes = [];
  for (const a of abonnes) {
    const u = parCode[await sha256hex("code|" + a.code)] || { cv: 0, appels: 0, usd: 0 };
    comptes.push({ offre: a.offre, actif: a.actif === 1, cree: a.cree, fin: a.fin || null, email: a.email || null, client: a.client || null,
      connecte: !!a.compte, cv: u.cv, appels: u.appels, usd: Math.round(u.usd * 1000) / 1000 });
  }
  const parMois = {};
  for (const c of conso) {
    const k = c.mois + "|" + c.offre, m = parMois[k] || (parMois[k] = { mois: c.mois, offre: c.offre, comptes: 0, cv: 0, appels: 0, usd: 0 });
    m.comptes++; m.cv += c.generations; m.appels += c.autres; m.usd += cout(c);
  }
  const passages = await tout(
    "SELECT COUNT(DISTINCT f.compte) AS n FROM abonnes f JOIN abonnes p ON p.compte = f.compte AND p.offre IN ('essentiel', 'pro', 'pass') AND p.cree > f.cree WHERE f.offre = 'free'");
  const retractations = await tout("SELECT ref, cree, nom, email, offre, souscription, message, traite FROM retractations ORDER BY cree DESC LIMIT 100");
  return reponse({
    genere: maintenant(), comptes,
    cout_mois: Object.values(parMois).map(m => ({ ...m, usd: Math.round(m.usd * 100) / 100 })).sort((x, y) => (y.mois + y.offre).localeCompare(x.mois + x.offre)),
    passages_free_payant: (passages[0] && passages[0].n) || 0,
    retractations,
  }, 200, origin);
}

export default {
  async fetch(request, env, ctx) {
    const chemin = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    if (chemin === "/stripe/webhook") {       // appelé par les serveurs de Stripe : pas d'en-tête Origin
      try { return await webhookStripe(request, env); }
      catch (e) { return new Response(JSON.stringify({ error: "Erreur du serveur." }), { status: 500, headers: { "content-type": "application/json" } }); }
    }
    const origin = request.headers.get("Origin") || "";
    if (!ORIGINES.includes(origin)) return erreur(403, "Origine non autorisée.", "null");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    try {
      if (chemin === "/offres/recherche") return await rechercheOffres(request, env, origin);
      if (chemin === "/free/inscription") return await inscriptionFree(request, env, origin, ctx);
      if (chemin === "/stripe/code") return await codeApresPaiement(request, env, origin, ctx);
      if (chemin === "/stripe/valider") return await validerPaiement(request, env, origin);
      if (chemin === "/stripe/statut") return await statutAbonnement(request, env, origin);
      if (chemin === "/stripe/resilier") return await resilierAbonnement(request, env, origin, ctx);
      if (chemin === "/retractation") return await retractation(request, env, origin, ctx);
      if (chemin === "/admin/donnees") return await console_(request, env, origin);
      if (chemin.startsWith("/sync/")) return await synchro(request, env, origin, chemin);
      return await relais(request, env, origin);
    } catch (e) {
      console.error("Erreur", chemin, e && e.stack ? e.stack : String(e));   // visible dans Cloudflare > jalon-relais > Logs
      return erreur(500, "Erreur du serveur. Réessayez dans un instant.", origin);
    }
  },

  // Chaque nuit : avertissement 7 jours avant, puis suppression des comptes 6 mois après la fin de l'abonnement ;
  // comptes sans abonnement (testeurs) sans connexion depuis CONSERVATION_JOURS ; compteurs périmés
  async scheduled(event, env) {
    if (!env.DB) return;
    const t = Date.now(), apres = APRES_FIN_JOURS * 864e5, preavis = PREAVIS_JOURS * 864e5;
    // 0 bis. Préavis de 30 jours aux comptes Free créés avant FREE_LETTRE (CGV art. 4 bis) : e-mail « preavis_free »
    //        via [JLT] 19, une fois par compte, par lots de 15 (limite de sous-requêtes d'un Worker)
    // Désactivé par défaut : ne part que si la variable PREAVIS_FREE vaut « oui » (décision de Maxence du 27/11 : vérifier d'abord la liste)
    if (env.PREAVIS_FREE === "oui" && t >= FREE_LETTRE && t < FREE_FIN_PREAVIS) {
      try {
        const lot = await env.DB.prepare(
          "SELECT email_h, email FROM gratuits WHERE cree < ?1 AND email IS NOT NULL AND preavis IS NULL LIMIT 15"
        ).bind(FREE_LETTRE).all();
        for (const g of (lot.results || [])) {
          if (await envoyerMailFree(env, { type: "preavis_free", email: g.email, date: dateFr(FREE_FIN_PREAVIS) }))
            await env.DB.prepare("UPDATE gratuits SET preavis = ?1 WHERE email_h = ?2").bind(t, g.email_h).run();
        }
      } catch (e) {}                              // colonne preavis absente : migration du 27/11 pas faite
    }
    // 0. Pass 30 jours arrivés à leur fin : accès coupé (la conservation de 6 mois part de la date de fin, comme un abonnement)
    try { await env.DB.prepare("UPDATE abonnes SET actif = 0 WHERE offre = 'pass' AND actif = 1 AND fin IS NOT NULL AND fin <= ?1").bind(t).run(); } catch (e) {}
    // 1. Avertissement : abonnement terminé, suppression dans 7 jours au plus, pas encore averti
    const aAvertir = await env.DB.prepare(
      "SELECT code, client, fin FROM abonnes WHERE actif = 0 AND fin IS NOT NULL AND averti = 0 AND fin + ?1 - ?2 <= ?3 LIMIT 50"
    ).bind(apres, preavis, t).all();
    for (const r of (aAvertir.results || [])) {
      const h = await sha256hex("code|" + r.code);
      const compte = await env.DB.prepare("SELECT id FROM sync WHERE code_h = ?1 LIMIT 1").bind(h).first();
      let ok = true;
      if (compte && env.STRIPE_KEY) {
        const email = await emailClient(env, r.client);
        ok = !email || await envoyerMail(env, { type: "avertissement", email, date: dateFr(Math.max(r.fin + apres, t + preavis)) });
      }
      if (ok) await env.DB.prepare("UPDATE abonnes SET averti = ?1 WHERE code = ?2").bind(t, r.code).run();
    }
    // 2. Suppression : 6 mois après la fin, et au moins 7 jours après l'avertissement
    const aSupprimer = await env.DB.prepare(
      "SELECT code FROM abonnes WHERE actif = 0 AND fin IS NOT NULL AND averti > 0 AND fin + ?1 <= ?2 AND averti + ?3 <= ?2 LIMIT 200"
    ).bind(apres, t, preavis).all();
    for (const r of (aSupprimer.results || [])) {
      await env.DB.prepare("DELETE FROM sync WHERE code_h = ?1").bind(await sha256hex("code|" + r.code)).run();
      await env.DB.prepare("UPDATE abonnes SET averti = -1 WHERE code = ?1").bind(r.code).run();   // -1 = données supprimées
    }
    // 3 bis. Offre Free : données en ligne supprimées après 12 mois sans connexion ; l'adresse e-mail est effacée
    //        (seule son empreinte reste, pour qu'une même adresse ne récupère pas un nouveau quota gratuit)
    try {
      const vieux = await env.DB.prepare(
        "SELECT a.code, g.email_h FROM abonnes a JOIN gratuits g ON g.session = a.session WHERE a.offre = 'free' AND g.email IS NOT NULL AND a.cree < ?1 LIMIT 200"
      ).bind(t - FREE_INACTIF_JOURS * 864e5).all();
      for (const r of (vieux.results || [])) {
        const ch = await sha256hex("code|" + r.code);
        const actif = await env.DB.prepare("SELECT 1 FROM sync WHERE code_h = ?1 AND accessed >= ?2 LIMIT 1").bind(ch, t - FREE_INACTIF_JOURS * 864e5).first();
        if (actif) continue;
        await env.DB.prepare("DELETE FROM sync WHERE code_h = ?1").bind(ch).run();
        await env.DB.prepare("UPDATE gratuits SET email = NULL WHERE email_h = ?1").bind(r.email_h).run();
      }
    } catch (e) {}
    // 3. Comptes non liés à un abonnement (codes testeurs) : 400 jours sans connexion
    await env.DB.prepare("DELETE FROM sync WHERE code_h IS NULL AND accessed < ?1").bind(t - CONSERVATION_JOURS * 864e5).run();
    await env.DB.prepare("DELETE FROM rate WHERE exp < ?1").bind(Math.floor(Date.now() / 1000)).run();
    try { await env.DB.prepare("DELETE FROM conso WHERE mois < ?1 AND offre != 'free'").bind(new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 7)).run(); } catch (e) {}
  },
};
