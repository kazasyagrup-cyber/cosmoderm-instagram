// Direct oto-cevabı (16.12.2026, kullanıcı «evet yaz»): comments.mjs ile aynı workflow'da 15 dk'da bir.
// Kurallar:
//  - Yalnız fiyat / sipariş / teslimat / orijinallik / toptan soran ya da bizim gönderimizi paylaşan mesajlara cevap.
//  - Sohbete YALNIZ BİR KEZ: sohbette hesabımızdan (insan ya da bot) tek bir mesaj bile varsa bot karışmaz.
//  - Sağlık / şikâyet → cevap yok, sahibine bildirim (GitHub issue).
//  - Instagram kuralı: müşterinin son mesajından itibaren 24 saat içinde cevap verilebilir.
// Ortam: IG_TOKEN, IG_USER_ID, WA_ORDER, DRY_RUN=1 (göndermez), DM_ONLY=<kullanıcı adı> (yalnız o kişi — deneme)
import fs from 'node:fs';
import {classify, composeDm, notifyOwner} from './comments.mjs';

const TOKEN = process.env.IG_TOKEN;
const USER = process.env.IG_USER_ID;
const V = process.env.GRAPH_VERSION || 'v23.0';
const DRY = process.env.DRY_RUN === '1';
const ONLY = (process.env.DM_ONLY || '').replace(/^@/, '').toLowerCase();
const ME = 'cosmoderm.kz';
const MAX_PER_RUN = 15;
const WINDOW_H = 23; // 24 saat sınırına pay
const BOT_RE = /^(Здравствуйте|Сәлеметсіз бе)(, [^!]*)?! 🤍/;
const HUMAN_D = 3; // hesaptan son 3 gün içinde yazıldıysa (elle konuşma) bot karışmaz
const statePath = 'state/dm.json';
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
const posted = fs.existsSync('state/posted.json') ? JSON.parse(fs.readFileSync('state/posted.json', 'utf8')) : {};
const fileOfMedia = Object.fromEntries(Object.entries(posted).filter(([, v]) => v?.id).map(([f, v]) => [v.id, f]));

const api = async (path, params = {}, method = 'GET', json = null) => {
	const url = new URL(path.startsWith('http') ? path : `https://graph.instagram.com/${V}/${path}`);
	let res;
	if (method === 'GET') {
		if (!path.startsWith('http')) url.search = new URLSearchParams({...params, access_token: TOKEN});
		res = await fetch(url);
	} else {
		url.search = new URLSearchParams({access_token: TOKEN});
		res = await fetch(url, {method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(json)});
	}
	const out = await res.json();
	if (!res.ok || out.error) throw new Error(`${path.slice(0, 60)}: ${JSON.stringify(out.error || out)}`);
	return out;
};

const DIRECT = {
	ru: {
		hi: (u) => `Здравствуйте${u ? ', ' + u : ''}! 🤍 Спасибо, что написали в CosmoDerm.`,
		ask: 'Какой товар вас интересует? Напишите название или отправьте фото/ссылку — подскажем цену 💬',
	},
	kz: {
		hi: (u) => `Сәлеметсіз бе${u ? ', ' + u : ''}! 🤍 CosmoDerm-ге жазғаныңызға рахмет.`,
		ask: 'Қай өнім қызықтырады? Атауын жазыңыз немесе фото/сілтеме жіберіңіз — бағасын айтамыз 💬',
	},
};

// paylaşılan gönderi → bizim medya → dosya adı (kısa kod eşleşmesi)
let ourMedia = null;
async function mediaFileFromShares(msgs) {
	const links = [];
	for (const m of msgs) {
		for (const s of m.shares?.data || []) if (s.link) links.push(s.link);
		for (const a of m.attachments?.data || []) for (const v of [a.video_data?.url, a.image_data?.url, a.generic_template?.url, a.payload?.url]) if (v) links.push(v);
	}
	if (!links.length) return {shared: false};
	if (!ourMedia) ourMedia = (await api(`${USER}/media`, {fields: 'id,permalink', limit: 100})).data || [];
	for (const l of links) {
		const code = (l.match(/\/(?:p|reel|reels)\/([\w-]+)/) || [])[1];
		const hit = code && ourMedia.find((m) => (m.permalink || '').includes(`/${code}/`));
		if (hit) return {shared: true, file: fileOfMedia[hit.id]};
	}
	return {shared: true};
}

async function conversations() {
	const fields = 'id,updated_time,participants,messages.limit(10){id,created_time,from,message,shares,attachments}';
	try {
		return (await api('me/conversations', {platform: 'instagram', fields, limit: 25})).data || [];
	} catch (e) {
		// shares/attachments alanı reddedilirse metinle devam
		console.error('uyarı (alanlar):', e.message);
		return (await api('me/conversations', {platform: 'instagram', fields: 'id,updated_time,participants,messages.limit(10){id,created_time,from,message}', limit: 25})).data || [];
	}
}

async function main() {
	if (!TOKEN || !USER) throw new Error('IG_TOKEN / IG_USER_ID eksik');
	const convs = await conversations();
	let n = 0;
	for (const cv of convs) {
		if (n >= MAX_PER_RUN) break;
		const msgs = (cv.messages?.data || []).slice().reverse(); // eskiden yeniye
		if (!msgs.length) continue;
		const isMe = (m) => m.from?.username === ME || m.from?.id === USER;
		// yalnız bizim SON mesajımızdan sonra gelenler (16.12: eski bot/yorum mesajı olan sohbetler de cevap alabilsin)
		let cut = -1;
		msgs.forEach((m, i) => isMe(m) && (cut = i));
		const theirs = msgs.slice(cut + 1);
		if (!theirs.length) continue; // son söz bizde
		const who = theirs[0].from || {};
		if (ONLY && (who.username || '').toLowerCase() !== ONLY) continue;
		const last = theirs[theirs.length - 1];
		if (state[cv.id]?.last === last.id || state[`__seen:${cv.id}`] === last.id) continue; // bu mesaja zaten bakıldı
		if (state[cv.id]?.at && Date.now() - Date.parse(state[cv.id].at) < HUMAN_D * 864e5) continue; // bot yakın zamanda cevap verdi
		// botların kendi mesajları (selamlamadan tanınır) «elle konuşma» sayılmaz
		const human = msgs.filter((m) => isMe(m) && !BOT_RE.test(m.message || '')).pop();
		if (human && Date.now() - Date.parse(human.created_time) < HUMAN_D * 864e5) {
			// hesaptan biri son 3 günde yazmış → konuşma elle sürüyor, karışma
			state[`__seen:${cv.id}`] = last.id;
			continue;
		}
		if (Date.now() - Date.parse(last.created_time) > WINDOW_H * 3600e3) {
			state[`__seen:${cv.id}`] = last.id; // 24 saat geçmiş — Instagram izin vermez
			continue;
		}
		const text = theirs.map((m) => m.message || '').filter(Boolean).join('\n');
		const sh = await mediaFileFromShares(theirs);
		const c = classify(text || '-', sh.file);
		if (sh.shared && !text.trim()) {
			// yalnız gönderi paylaşıp yazmadan soran → fiyat sorusu say
			c.price = true;
			c.action = 'dm';
		}
		const rec = {at: new Date().toISOString(), last: last.id, user: who.username, text: text.slice(0, 300), file: sh.file || null, action: c.action};
		if (c.action === 'notify' && (c.health || c.complaint)) {
			await notifyOwner(`📩 CosmoDerm Instagram Direct — cevap gerekiyor\n@${who.username}: "${text.slice(0, 400)}"`);
			state[`__seen:${cv.id}`] = last.id;
			state[`__notify:${cv.id}`] = rec;
			continue;
		}
		if (c.action !== 'dm') {
			// fiyat/sipariş sorusu değil (selam, reklam, spam…) — karışmıyoruz; yeni mesaj gelirse yeniden bakılsın diye son mesaj kimliği saklanır
			if (state[`__seen:${cv.id}`] !== last.id) console.log('ATLANDI (konu dışı):', '@' + who.username, JSON.stringify(text.slice(0, 80)));
			state[`__seen:${cv.id}`] = last.id;
			continue;
		}
		const msg = composeDm(c, '', DIRECT[c.lang]);
		n++;
		if (DRY) {
			console.log(`DRY Direct -> @${who.username} (${sh.file || 'ürün yok'}):\n${msg}\n---`);
			continue;
		}
		try {
			await api(`${USER}/messages`, {}, 'POST', {recipient: {id: who.id}, message: {text: msg}});
			state[cv.id] = rec;
			console.log('DIRECT CEVAPLANDI:', '@' + who.username, sh.file || '-');
		} catch (e) {
			const k = `__err:${cv.id}`;
			state[k] = (state[k] || 0) + 1;
			if (state[k] >= 3) {
				state[`__seen:${cv.id}`] = last.id;
				state[`__error:${cv.id}`] = {...rec, error: String(e.message).slice(0, 300)};
				delete state[k];
			}
			console.error('HATA:', '@' + who.username, e.message);
		}
	}
	if (!DRY) {
		fs.mkdirSync('state', {recursive: true});
		fs.writeFileSync(statePath, JSON.stringify(state, null, 1));
	}
	console.log(`direct: ${n} cevap`);
}
await main();
