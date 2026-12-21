/**
 * Recipe box helper: a free Google Apps Script that keeps your Gemini key hidden.
 *
 * Setup (once):
 *  1. Project Settings (gear icon) > Script properties > Add property:
 *       GEMINI_KEY = your key from https://aistudio.google.com/apikey
 *  2. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone.
 *  3. Copy the Web app URL (ends in /exec) into Recipe box.
 *
 * The app talks to it with POST requests whose body is JSON:
 *   {action:"ai",   prompt:"...", images:[{mime:"image/jpeg", data:"<base64>"}]}  ->  {text:"..."}
 *   {action:"page", url:"https://..."}  ->  {recipe:{...}|null, text:"page text", title:"..."}
 *   {action:"social", url:"YouTube/TikTok/Instagram link"}  ->  {site, title, text (description or caption), link (a recipe page it points to)}
 *   {action:"ai", prompt, video:"YouTube link"}  ->  Gemini watches the video
 *   {action:"ai", prompt, web:true}  ->  Gemini may open the link and search the web (for sites that block this script)
 *   {action:"img", url:"picture address"}  ->  {mime, data:"<base64>"} (the recipe's picture for its card)
 */

var MODEL = 'gemini-3.5-flash-lite';   // free tier, reads photos; change here to switch model
var DAILY_CAP = 400;                   // most AI requests a day for everyone together

function doGet() {
  return out_({ok: true, app: 'Recipe box helper'});
}

function doPost(e) {
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (req.action === 'ai') return out_(ai_(req));
    if (req.action === 'page') return out_(page_(req.url));
    if (req.action === 'social') return out_(social_(req.url));
    if (req.action === 'img') return out_(img_(req.url));
    return out_({error: 'unknown'});
  } catch (err) {
    return out_({error: String(err && err.message || err).slice(0, 200)});
  }
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- AI through Gemini ---------- */
function ai_(req) {
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_KEY');
  if (!key) return {error: 'no_key'};
  var prompt = String(req.prompt || '').slice(0, 60000);
  if (!prompt) return {error: 'empty'};

  // shared daily allowance, so testers can't use up the free quota by accident
  var lock = LockService.getScriptLock();
  lock.waitLock(5000);
  var props = PropertiesService.getScriptProperties();
  var day = Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd');
  var used = props.getProperty('used_' + day);
  used = used ? Number(used) : 0;
  if (used >= DAILY_CAP) { lock.releaseLock(); return {error: 'daily_limit'}; }
  props.setProperty('used_' + day, String(used + 1));
  lock.releaseLock();

  var parts = [];
  var vid = String(req.video || '');
  if (/^https:\/\/(www\.|m\.)?(youtube\.com\/(watch\?v=|shorts\/)|youtu\.be\/)[\w-]+/.test(vid)) parts.push({file_data: {file_uri: vid}});
  parts.push({text: prompt});
  var imgs = Array.isArray(req.images) ? req.images.slice(0, 4) : [];
  imgs.forEach(function (im) {
    if (im && im.data && /^image\//.test(im.mime || '')) parts.push({inline_data: {mime_type: im.mime, data: im.data}});
  });

  var body = {contents: [{role: 'user', parts: parts}]};
  if (vid && parts.length > 1) body.generationConfig = {mediaResolution: 'MEDIA_RESOLUTION_LOW'};
  // web: let Gemini open the link itself, or search for it. If Google refuses one way, try the next.
  var tries = req.web === true ? [[{url_context: {}}, {google_search: {}}], [{url_context: {}}], [{google_search: {}}]] : [null];
  var res, code, why = [];
  for (var i = 0; i < tries.length; i++) {
    if (tries[i]) body.tools = tries[i]; else delete body.tools;
    res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: {'x-goog-api-key': key},
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
    code = res.getResponseCode();
    if (code < 400) break;
    why.push(code + ' ' + res.getContentText().slice(0, 200));
  }
  if (code === 429 && !req.web) return {error: 'busy'};
  if (code >= 400) return {error: code === 429 ? 'busy' : 'gemini_' + code, detail: why.join(' | ').slice(0, 700)};
  var reply = JSON.parse(res.getContentText());
  var c = reply.candidates && reply.candidates[0];
  var text = c && c.content && c.content.parts ? c.content.parts.map(function (p) { return p.text || ''; }).join('') : '';
  return {text: text};
}

/* ---------- read a recipe web page (no AI needed for most sites) ---------- */
function page_(url) {
  url = String(url || '');
  if (!/^https?:\/\/[^\/\s]+\.[a-z]{2,}/i.test(url)) return {error: 'bad_url'};
  var res = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true, followRedirects: true,
    headers: {'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Mobile Safari/537.36', 'Accept-Language': 'en'}
  });
  if (res.getResponseCode() >= 400) return {error: 'blocked', code: res.getResponseCode()};
  var html = res.getContentText().slice(0, 3000000);

  // most recipe sites hide a tidy copy of the recipe for Google (schema.org Recipe)
  var recipe = null, m, re = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  while (!recipe && (m = re.exec(html))) {
    try { recipe = findRecipe_(JSON.parse(m[1].trim())); } catch (err) {}
  }
  var title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  var text = html
    .replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, 30000);
  var og = (html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i) || [])[1] || '';
  var image = (recipe && imgUrl_(recipe.image)) || decode_(og);
  return {recipe: recipe ? slim_(recipe) : null, text: text, title: decode_(title.trim()), image: /^https?:\/\//i.test(image) ? image : ''};
}

/* ---------- recipe videos: the words the cook wrote under the video ---------- */
function social_(url) {
  url = String(url || '');
  var ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
  var get = function (u, agent) {
    var r = UrlFetchApp.fetch(u, {muteHttpExceptions: true, followRedirects: true,
      headers: {'User-Agent': agent || ua, 'Accept-Language': 'en', 'Cookie': 'CONSENT=YES+1'}});
    return r.getResponseCode() < 400 ? r.getContentText().slice(0, 4000000) : '';
  };
  var json_ = function (h, re) { var m = h.match(re); if (!m) return ''; try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return ''; } };
  var meta_ = function (h, name) { var m = h.match(new RegExp('<meta[^>]+(?:property|name)="' + name + '"[^>]+content="([^"]*)"', 'i')); return m ? decodeKeep_(m[1]) : ''; };
  var site = /youtu\.?be/i.test(url) ? 'youtube' : /tiktok\.com/i.test(url) ? 'tiktok' : /instagram\.com/i.test(url) ? 'instagram' : /facebook\.com|fb\.watch/i.test(url) ? 'facebook' : '';
  if (!site) return {error: 'bad_url'};
  var title = '', text = '', h = '';
  if (site === 'youtube') {
    h = get(url);
    text = json_(h, /"shortDescription":"((?:[^"\\]|\\.)*)"/);
    title = decode_(((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/ - YouTube$/, ''));
  } else if (site === 'tiktok') {
    h = get(url);
    text = json_(h, /"desc":"((?:[^"\\]|\\.)*)"/) || meta_(h, 'og:description');
    if (!text) { try { var o = JSON.parse(get('https://www.tiktok.com/oembed?url=' + encodeURIComponent(url)) || '{}'); text = o.title || ''; } catch (e) {} }
  } else {
    // Instagram and Facebook show the caption to link previews, when they allow it at all
    h = get(url, 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)');
    text = meta_(h, 'og:description') || meta_(h, 'description');
    text = text.replace(/^[\d,.]+[KkMm]? likes?, [\d,.]+[KkMm]? comments? - [^:]+:\s*/, '').replace(/^"|"$/g, '');
    title = meta_(h, 'og:title');
  }
  // a link in the description to the full written recipe
  var links = (text.match(/https?:\/\/[^\s)"']+/g) || []).filter(function (l) {
    return !/(amzn|amazon|bit\.ly\/shop|instagram|tiktok|facebook|twitter|x\.com|youtube|youtu\.be|patreon|linktr|ltk|shopmy|spotify|apple\.co|threads)/i.test(l);
  });
  var link = '';
  for (var i = 0; i < links.length && i < 3 && !link; i++) {
    try { var pg = page_(links[i]); if (pg.recipe && pg.recipe.ingredients.length) link = links[i]; } catch (e) {}
  }
  var image = '';
  if (site === 'youtube') { var id = (url.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([\w-]{11})/) || [])[1]; if (id) image = 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg'; }
  else image = meta_(h, 'og:image');
  return {site: site, title: title, text: String(text || '').slice(0, 8000), link: link, image: /^https?:\/\//i.test(image) ? image : ''};
}

function decodeKeep_(s) {
  // like decode_, but keeps line breaks so ingredient lists stay readable
  return String(s).split(/&#10;|\n/).map(decode_).join('\n');
}

function findRecipe_(o) {
  if (!o || typeof o !== 'object') return null;
  if (Array.isArray(o)) { for (var i = 0; i < o.length; i++) { var r = findRecipe_(o[i]); if (r) return r; } return null; }
  var t = o['@type'];
  if (t === 'Recipe' || (Array.isArray(t) && t.indexOf('Recipe') >= 0)) return o;
  return findRecipe_(o['@graph']) || findRecipe_(o.mainEntity);
}

function steps_(x, out) {
  out = out || [];
  if (!x) return out;
  if (typeof x === 'string') { x.split(/\n+/).forEach(function (s) { s = decode_(s.trim()); if (s) out.push(s); }); return out; }
  if (Array.isArray(x)) { x.forEach(function (y) { steps_(y, out); }); return out; }
  if (x.itemListElement) return steps_(x.itemListElement, out);
  if (x.text) return steps_(x.text, out);
  if (x.name) return steps_(x.name, out);
  return out;
}

/* the recipe's picture, so its card in the app has a photo */
function imgUrl_(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return imgUrl_(x[0]);
  return String(x.url || x.contentUrl || '');
}

function img_(url) {
  url = String(url || '');
  if (!/^https?:\/\//i.test(url)) return {error: 'bad_url'};
  var res = UrlFetchApp.fetch(url, {muteHttpExceptions: true, followRedirects: true,
    headers: {'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Mobile Safari/537.36'}});
  if (res.getResponseCode() >= 400) return {error: 'blocked'};
  var blob = res.getBlob(), mime = String(blob.getContentType() || '').split(';')[0];
  if (!/^image\/(jpeg|png|webp|gif)$/i.test(mime)) return {error: 'not_image'};
  var bytes = blob.getBytes();
  if (bytes.length > 4000000) return {error: 'too_big'};
  return {mime: mime, data: Utilities.base64Encode(bytes)};
}

function slim_(r) {
  var y = r.recipeYield; if (Array.isArray(y)) y = y[0];
  return {
    name: decode_(String(r.name || '')),
    yield: String(y || ''),
    totalTime: String(r.totalTime || ''),
    ingredients: (r.recipeIngredient || r.ingredients || []).map(function (s) { return decode_(String(s)); }),
    steps: steps_(r.recipeInstructions)
  };
}

function decode_(s) {
  return String(s).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&#039;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ').replace(/&deg;/g, '°').replace(/&frac12;/g, '½').replace(/&frac14;/g, '¼').replace(/&frac34;/g, '¾')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(n); }).replace(/\s+/g, ' ').trim();
}
