'use strict';
/*
 * File Browser service for TizenBrew.
 *
 * This file runs in TizenBrew's Node.js service component on the TV.
 * That is the whole trick: the web UI on its own is sandboxed, but this
 * service can use Node's fs module, so it can list the real filesystem
 * (root, internal storage, USB mounts, already-mounted network shares)
 * and stream files back to the UI.
 *
 * Security note: the server binds to 127.0.0.1 ONLY. It can read and
 * delete files, so it must never be reachable from the LAN.
 *
 * No dependencies. Only Node built-ins, and deliberately old-style
 * JavaScript so it runs on the older Node versions inside Tizen TVs.
 */

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');
var os = require('os');
var dgram = require('dgram');
var url = require('url');

var PORT = 8097;
var VERSION = '1.0.0';
var server = null;
var started = false;
var webdavSessions = {};
var sessionCounter = 0;

var MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.xml': 'text/xml', '.html': 'text/html; charset=utf-8',
  '.css': 'text/css', '.js': 'text/javascript',
  '.pdf': 'application/pdf', '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt'
};

var PROTECTED_PATHS = [
  '/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64',
  '/media', '/mnt', '/opt', '/proc', '/root', '/run', '/sbin', '/sys',
  '/tmp', '/usr', '/var'
];

function mimeFor(p) {
  return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

function sendJson(res, status, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJson(res, status, { error: message, code: code || null });
}

function readBody(req, cb) {
  var chunks = [];
  var size = 0;
  req.on('data', function (c) {
    size += c.length;
    if (size > 1024 * 1024) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', function () {
    var text = Buffer.concat(chunks).toString('utf8');
    if (!text) { cb(null, {}); return; }
    try { cb(null, JSON.parse(text)); } catch (e) { cb(e); }
  });
  req.on('error', function (e) { cb(e); });
}

function safePath(p) {
  if (!p || typeof p !== 'string') return null;
  if (p.indexOf('\0') !== -1) return null;
  return path.posix.normalize(p.charAt(0) === '/' ? p : '/' + p);
}

function statInfo(fullPath, name) {
  var lst;
  try { lst = fs.lstatSync(fullPath); } catch (e) { return null; }
  var isLink = lst.isSymbolicLink();
  var st = lst;
  if (isLink) {
    try { st = fs.statSync(fullPath); } catch (e2) { st = lst; }
  }
  return {
    name: name,
    path: fullPath,
    isDir: st.isDirectory(),
    isFile: st.isFile(),
    isSymlink: isLink,
    size: st.isFile() ? st.size : 0,
    mtime: st.mtime ? st.mtime.getTime() : 0,
    mode: '0' + (lst.mode & 0o777).toString(8),
    ext: st.isDirectory() ? '' : path.extname(name).toLowerCase().replace('.', '')
  };
}

function parseMounts() {
  var mounts = [];
  var text = '';
  try { text = fs.readFileSync('/proc/mounts', 'utf8'); } catch (e) { return mounts; }
  text.split('\n').forEach(function (line) {
    if (!line) return;
    var parts = line.split(' ');
    if (parts.length < 3) return;
    var unescape = function (s) {
      return s.replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\134/g, '\\');
    };
    mounts.push({
      device: unescape(parts[0]),
      mountpoint: unescape(parts[1]),
      fstype: parts[2]
    });
  });
  return mounts;
}

function storageInfo(p) {
  var out = { total: 0, free: 0 };
  try {
    if (fs.statfsSync) {
      var s = fs.statfsSync(p);
      out.total = s.blocks * s.bsize;
      out.free = s.bfree * s.bsize;
    }
  } catch (e) { /* older Node on Tizen has no statfs; UI hides the bar */ }
  return out;
}

function getPlaces() {
  var places = [];
  var seen = {};
  function add(label, p, kind, detail) {
    if (!p || seen[p]) return;
    var exists = false;
    try { exists = fs.statSync(p).isDirectory(); } catch (e) { exists = false; }
    if (!exists) return;
    seen[p] = true;
    var info = storageInfo(p);
    places.push({
      label: label, path: p, kind: kind, detail: detail || p,
      total: info.total, free: info.free
    });
  }

  add('Root', '/', 'root', 'Entire filesystem');
  var home = '';
  try { home = os.homedir(); } catch (e) { home = process.env.HOME || ''; }
  add('Home', home, 'home');
  add('Internal media', '/opt/usr/media', 'internal');
  add('Internal media', '/opt/media', 'internal');
  add('Internal storage', '/opt/storage', 'internal');
  add('Apps data', '/opt/usr/apps', 'internal');
  add('Temp', '/tmp', 'internal');

  // Mounted drives: USB sticks, HDDs, and any network share the TV
  // itself has already mounted (cifs / nfs).
  var externalFs = ['vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'msdos'];
  var networkFs = ['cifs', 'smb3', 'nfs', 'nfs4', 'fuse.sshfs'];
  parseMounts().forEach(function (m) {
    var mp = m.mountpoint;
    if (networkFs.indexOf(m.fstype) !== -1) {
      add(path.posix.basename(mp) || mp, mp, 'network', m.fstype + '  ' + m.device);
    } else if (externalFs.indexOf(m.fstype) !== -1 ||
               /usb/i.test(mp) || /removable/i.test(mp)) {
      if (mp === '/' || mp.indexOf('/proc') === 0 || mp.indexOf('/sys') === 0) return;
      add(path.posix.basename(mp) || 'USB drive', mp, 'external', m.fstype + '  ' + mp);
    }
  });

  // Samsung TVs commonly expose USB drives under one of these parents
  // even when /proc/mounts is not readable from the service sandbox.
  ['/opt/media', '/media', '/mnt', '/run/media', '/opt/storage/usb'].forEach(function (parent) {
    var names = [];
    try { names = fs.readdirSync(parent); } catch (e) { return; }
    names.forEach(function (name) {
      var full = parent + '/' + name;
      var isDir = false;
      try { isDir = fs.statSync(full).isDirectory(); } catch (e) { isDir = false; }
      if (isDir && /usb|sda|sdb|drive|disk|removable/i.test(name)) {
        add(name, full, 'external', full);
      }
    });
  });

  return places;
}

function listDir(p) {
  var names = fs.readdirSync(p);
  var entries = [];
  var truncated = false;
  for (var i = 0; i < names.length; i++) {
    if (entries.length >= 3000) { truncated = true; break; }
    var full = p === '/' ? '/' + names[i] : p + '/' + names[i];
    var info = statInfo(full, names[i]);
    if (info) entries.push(info);
  }
  return {
    path: p,
    parent: p === '/' ? null : path.posix.dirname(p),
    entries: entries,
    truncated: truncated
  };
}

function searchDir(root, query, limit) {
  var q = query.toLowerCase();
  var results = [];
  var queue = [{ dir: root, depth: 0 }];
  var visited = 0;
  var skip = { '/proc': 1, '/sys': 1, '/dev': 1 };
  while (queue.length && results.length < limit && visited < 30000) {
    var item = queue.shift();
    if (skip[item.dir]) continue;
    var names;
    try { names = fs.readdirSync(item.dir); } catch (e) { continue; }
    for (var i = 0; i < names.length && results.length < limit; i++) {
      visited++;
      var full = item.dir === '/' ? '/' + names[i] : item.dir + '/' + names[i];
      var info = statInfo(full, names[i]);
      if (!info) continue;
      if (names[i].toLowerCase().indexOf(q) !== -1) results.push(info);
      if (info.isDir && !info.isSymlink && item.depth < 7 && !skip[full]) {
        queue.push({ dir: full, depth: item.depth + 1 });
      }
    }
  }
  return results;
}

function deleteRecursive(p) {
  var lst = fs.lstatSync(p);
  if (lst.isDirectory() && !lst.isSymbolicLink()) {
    fs.readdirSync(p).forEach(function (name) {
      deleteRecursive(p + '/' + name);
    });
    fs.rmdirSync(p);
  } else {
    fs.unlinkSync(p);
  }
}

function copyRecursive(src, dest) {
  var lst = fs.lstatSync(src);
  if (lst.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
  } else if (lst.isDirectory()) {
    fs.mkdirSync(dest);
    fs.readdirSync(src).forEach(function (name) {
      copyRecursive(src + '/' + name, dest + '/' + name);
    });
  } else {
    var data = fs.readFileSync(src);
    fs.writeFileSync(dest, data);
    try { fs.chmodSync(dest, lst.mode); } catch (e) { /* best effort */ }
  }
}

function uniqueDest(destDir, name) {
  var dest = destDir === '/' ? '/' + name : destDir + '/' + name;
  if (!fs.existsSync(dest)) return dest;
  var ext = path.posix.extname(name);
  var base = ext ? name.slice(0, -ext.length) : name;
  for (var i = 1; i < 1000; i++) {
    var candidate = (destDir === '/' ? '/' : destDir + '/') + base + ' (' + i + ')' + ext;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return dest;
}

function streamFile(req, res, p) {
  var st;
  try { st = fs.statSync(p); } catch (e) { sendError(res, 404, 'File not found', e.code); return; }
  if (!st.isFile()) { sendError(res, 400, 'Not a file'); return; }
  var type = mimeFor(p);
  var range = req.headers.range;
  if (range) {
    var m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      var start = m[1] ? parseInt(m[1], 10) : 0;
      var end = m[2] ? parseInt(m[2], 10) : st.size - 1;
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        res.end();
        return;
      }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*'
      });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(p, { start: start, end: end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*'
  });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(p).pipe(res);
}

/* ---------------- WebDAV ---------------- */

function decodeXml(s) {
  if (!s) return '';
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 10)); })
    .replace(/&amp;/g, '&');
}

function tagText(xml, tag) {
  var re = new RegExp('<(?:[A-Za-z0-9_-]+:)?' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?' + tag + '>', 'i');
  var m = re.exec(xml);
  return m ? decodeXml(m[1].trim()) : '';
}

function httpRequest(targetUrl, options, body, cb) {
  var parsed;
  try { parsed = url.parse(targetUrl); } catch (e) { cb(e); return; }
  var lib = parsed.protocol === 'https:' ? https : http;
  var req = lib.request({
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.path || '/',
    method: options.method || 'GET',
    headers: options.headers || {},
    rejectUnauthorized: false
  }, function (res) {
    if (options.stream) { cb(null, res); return; }
    var chunks = [];
    var size = 0;
    res.on('data', function (c) {
      size += c.length;
      if (size < 8 * 1024 * 1024) chunks.push(c);
    });
    res.on('end', function () {
      cb(null, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  req.setTimeout(options.timeout || 10000, function () {
    req.destroy(new Error('Request timed out'));
  });
  req.on('error', cb);
  if (body) req.write(body);
  req.end();
}

function authHeader(username, password) {
  if (!username) return {};
  return { Authorization: 'Basic ' + Buffer.from(username + ':' + (password || '')).toString('base64') };
}

function webdavList(targetUrl, username, password, cb) {
  var headers = authHeader(username, password);
  headers.Depth = '1';
  headers['Content-Type'] = 'application/xml';
  var body = '<?xml version="1.0"?><propfind xmlns="DAV:"><prop>' +
    '<displayname/><resourcetype/><getcontentlength/>' +
    '<getlastmodified/><getcontenttype/></prop></propfind>';
  httpRequest(targetUrl, { method: 'PROPFIND', headers: headers }, body, function (err, res, text) {
    if (err) { cb(err); return; }
    if (res.statusCode === 401) { cb(new Error('WebDAV login rejected (401)')); return; }
    if (res.statusCode >= 400) { cb(new Error('WebDAV server returned ' + res.statusCode)); return; }
    var entries = [];
    var blocks = text.match(/<(?:[A-Za-z0-9_-]+:)?response(?:\s[^>]*)?>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) || [];
    blocks.forEach(function (block, index) {
      var href = tagText(block, 'href');
      if (!href) return;
      var absolute = url.resolve(targetUrl, href);
      var decodedPath = href;
      try { decodedPath = decodeURIComponent(url.parse(href).pathname || href); } catch (e) { /* keep raw */ }
      var name = tagText(block, 'displayname');
      if (!name) {
        var trimmed = decodedPath.replace(/\/+$/, '');
        name = trimmed.split('/').pop() || trimmed;
      }
      var isDir = /<(?:[A-Za-z0-9_-]+:)?collection[\s/>]/i.test(block);
      // The first response is the folder itself.
      if (index === 0 && isDir) return;
      var size = parseInt(tagText(block, 'getcontentlength'), 10) || 0;
      var modified = tagText(block, 'getlastmodified');
      entries.push({
        name: name,
        path: absolute,
        url: absolute,
        isDir: isDir,
        isFile: !isDir,
        isSymlink: false,
        size: size,
        mtime: modified ? Date.parse(modified) || 0 : 0,
        mode: '',
        ext: isDir ? '' : path.posix.extname(name).toLowerCase().replace('.', ''),
        network: 'webdav'
      });
    });
    cb(null, entries);
  });
}

/* ---------------- DLNA / UPnP ---------------- */

function fetchText(targetUrl, cb) {
  httpRequest(targetUrl, { method: 'GET', timeout: 6000 }, null, function (err, res, text) {
    if (err) { cb(err); return; }
    cb(null, text || '');
  });
}

function dlnaDiscover(cb) {
  var socket;
  try { socket = dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
  catch (e) { cb(e); return; }
  var locations = {};
  var done = false;
  function finish() {
    if (done) return;
    done = true;
    try { socket.close(); } catch (e) { /* ignore */ }
    var urls = Object.keys(locations);
    if (!urls.length) { cb(null, []); return; }
    var servers = [];
    var pending = urls.length;
    urls.forEach(function (loc) {
      fetchText(loc, function (err, xml) {
        pending--;
        if (!err && xml) {
          var control = '';
          var serviceBlocks = xml.match(/<service>[\s\S]*?<\/service>/gi) || [];
          serviceBlocks.forEach(function (block) {
            if (/ContentDirectory/i.test(block)) {
              control = tagText(block, 'controlURL');
            }
          });
          if (control) {
            servers.push({
              name: tagText(xml, 'friendlyName') || 'Media server',
              detail: [tagText(xml, 'manufacturer'), tagText(xml, 'modelName')]
                .filter(Boolean).join(' '),
              location: loc,
              controlUrl: url.resolve(loc, control),
              kind: 'dlna'
            });
          }
        }
        if (pending === 0) cb(null, servers);
      });
    });
  }
  socket.on('message', function (msg) {
    var text = msg.toString('utf8');
    var m = /LOCATION:\s*(\S+)/i.exec(text);
    if (m) locations[m[1].trim()] = true;
  });
  socket.on('error', function () { finish(); });
  socket.bind(0, function () {
    var search = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\n' +
      'HOST: 239.255.255.250:1900\r\n' +
      'MAN: "ssdp:discover"\r\n' +
      'MX: 2\r\n' +
      'ST: urn:schemas-upnp-org:device:MediaServer:1\r\n\r\n'
    );
    socket.send(search, 0, search.length, 1900, '239.255.255.250');
    setTimeout(function () {
      socket.send(search, 0, search.length, 1900, '239.255.255.250');
    }, 600);
  });
  setTimeout(finish, 3200);
}

function dlnaBrowse(controlUrl, objectId, cb) {
  var soap = '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    '<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">' +
    '<ObjectID>' + objectId + '</ObjectID>' +
    '<BrowseFlag>BrowseDirectChildren</BrowseFlag>' +
    '<Filter>*</Filter><StartingIndex>0</StartingIndex>' +
    '<RequestedCount>500</RequestedCount><SortCriteria></SortCriteria>' +
    '</u:Browse></s:Body></s:Envelope>';
  httpRequest(controlUrl, {
    method: 'POST',
    timeout: 12000,
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPACTION: '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"'
    }
  }, soap, function (err, res, text) {
    if (err) { cb(err); return; }
    if (res.statusCode >= 400) { cb(new Error('DLNA server returned ' + res.statusCode)); return; }
    var didl = decodeXml(tagText(text, 'Result') || text);
    var entries = [];
    var blocks = didl.match(/<(container|item)\s[^>]*>[\s\S]*?<\/\1>/gi) || [];
    blocks.forEach(function (block) {
      var openTag = /<(container|item)\s([^>]*)>/i.exec(block);
      if (!openTag) return;
      var isDir = openTag[1].toLowerCase() === 'container';
      var idMatch = /\bid="([^"]*)"/i.exec(openTag[2]);
      var resMatch = /<res([^>]*)>([\s\S]*?)<\/res>/i.exec(block);
      var size = 0;
      if (resMatch) {
        var sizeMatch = /\bsize="(\d+)"/i.exec(resMatch[1]);
        if (sizeMatch) size = parseInt(sizeMatch[1], 10) || 0;
      }
      var name = tagText(block, 'title') || 'Untitled';
      entries.push({
        name: name,
        path: resMatch ? decodeXml(resMatch[2].trim()) : '',
        url: resMatch ? decodeXml(resMatch[2].trim()) : '',
        objectId: idMatch ? decodeXml(idMatch[1]) : '0',
        isDir: isDir,
        isFile: !isDir,
        isSymlink: false,
        size: size,
        mtime: 0,
        mode: '',
        ext: isDir ? '' : path.posix.extname(name).toLowerCase().replace('.', ''),
        network: 'dlna'
      });
    });
    cb(null, entries);
  });
}

/* ---------------- HTTP routing ---------------- */

function handle(req, res) {
  var parsed = url.parse(req.url, true);
  var route = parsed.pathname;
  var q = parsed.query || {};

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  try {
    if (route === '/' || route === '/health') {
      if (route === '/health') {
        sendJson(res, 200, {
          ok: true, app: 'tizenbrew-filebrowser', version: VERSION,
          platform: process.platform, arch: process.arch,
          home: (function () { try { return os.homedir(); } catch (e) { return ''; } })()
        });
      } else {
        var html = '<!doctype html><html><head><meta charset="utf-8">' +
          '<title>File Browser service</title></head>' +
          '<body style="background:#0b0e14;color:#e8ecf4;font-family:sans-serif;padding:40px">' +
          '<h1>File Browser service is running</h1>' +
          '<p>Open <b>File Browser</b> from TizenBrew to use it.</p></body></html>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      }
      return;
    }

    if (route === '/api/places') {
      sendJson(res, 200, { places: getPlaces() });
      return;
    }

    if (route === '/api/list') {
      var p = safePath(q.path || '/');
      if (!p) { sendError(res, 400, 'Bad path'); return; }
      sendJson(res, 200, listDir(p));
      return;
    }

    if (route === '/api/search') {
      var root = safePath(q.path || '/');
      if (!root || !q.q) { sendError(res, 400, 'Missing path or query'); return; }
      sendJson(res, 200, { path: root, query: q.q, entries: searchDir(root, q.q, 500) });
      return;
    }

    if (route === '/file') {
      var fp = safePath(q.path || '');
      if (!fp) { sendError(res, 400, 'Bad path'); return; }
      streamFile(req, res, fp);
      return;
    }

    if (route === '/api/text') {
      var tp = safePath(q.path || '');
      if (!tp) { sendError(res, 400, 'Bad path'); return; }
      var st = fs.statSync(tp);
      if (!st.isFile()) { sendError(res, 400, 'Not a file'); return; }
      var fd = fs.openSync(tp, 'r');
      var len = Math.min(st.size, 512 * 1024);
      var buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      fs.closeSync(fd);
      if (buf.indexOf(0) !== -1) { sendError(res, 415, 'This looks like a binary file'); return; }
      sendJson(res, 200, {
        path: tp, text: buf.toString('utf8'),
        truncated: st.size > len, size: st.size
      });
      return;
    }

    if (route === '/api/dlna/discover') {
      dlnaDiscover(function (err, servers) {
        if (err) { sendError(res, 500, err.message); return; }
        sendJson(res, 200, { servers: servers });
      });
      return;
    }

    if (route === '/api/webdav/file') {
      var session = webdavSessions[q.id];
      if (!session || !q.url) { sendError(res, 400, 'Missing WebDAV session'); return; }
      var headers = authHeader(session.username, session.password);
      if (req.headers.range) headers.Range = req.headers.range;
      httpRequest(q.url, { method: 'GET', headers: headers, stream: true, timeout: 30000 },
        null, function (err, upstream) {
          if (err) { sendError(res, 502, err.message); return; }
          var outHeaders = { 'Access-Control-Allow-Origin': '*' };
          ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(function (h) {
            if (upstream.headers[h]) outHeaders[h] = upstream.headers[h];
          });
          res.writeHead(upstream.statusCode, outHeaders);
          upstream.pipe(res);
        });
      return;
    }

    if (req.method === 'POST') {
      readBody(req, function (err, body) {
        if (err) { sendError(res, 400, 'Bad JSON body'); return; }
        try {
          if (route === '/api/mkdir') {
            var parent = safePath(body.path || '');
            var name = String(body.name || '').trim();
            if (!parent || !name || name.indexOf('/') !== -1) {
              sendError(res, 400, 'Bad folder name'); return;
            }
            var target = parent === '/' ? '/' + name : parent + '/' + name;
            fs.mkdirSync(target);
            sendJson(res, 200, { ok: true, path: target });
          } else if (route === '/api/rename') {
            var src = safePath(body.path || '');
            var newName = String(body.newName || '').trim();
            if (!src || src === '/' || !newName || newName.indexOf('/') !== -1) {
              sendError(res, 400, 'Bad rename request'); return;
            }
            var dest = path.posix.dirname(src) === '/'
              ? '/' + newName : path.posix.dirname(src) + '/' + newName;
            if (fs.existsSync(dest)) { sendError(res, 409, 'Something with that name already exists'); return; }
            fs.renameSync(src, dest);
            sendJson(res, 200, { ok: true, path: dest });
          } else if (route === '/api/delete') {
            var dp = safePath(body.path || '');
            if (!dp) { sendError(res, 400, 'Bad path'); return; }
            if (PROTECTED_PATHS.indexOf(dp) !== -1) {
              sendError(res, 403, 'Refusing to delete a system folder: ' + dp); return;
            }
            var isMount = parseMounts().some(function (m) { return m.mountpoint === dp; });
            if (isMount) { sendError(res, 403, 'Refusing to delete a mounted drive: ' + dp); return; }
            deleteRecursive(dp);
            sendJson(res, 200, { ok: true, path: dp });
          } else if (route === '/api/copy') {
            var from = safePath(body.path || '');
            var destDir = safePath(body.destDir || '');
            if (!from || !destDir || from === '/') { sendError(res, 400, 'Bad copy request'); return; }
            if (destDir === from || destDir.indexOf(from + '/') === 0) {
              sendError(res, 400, 'Cannot copy a folder into itself'); return;
            }
            var destPath = uniqueDest(destDir, path.posix.basename(from));
            if (body.move) {
              try {
                fs.renameSync(from, destPath);
              } catch (e) {
                copyRecursive(from, destPath);
                deleteRecursive(from);
              }
            } else {
              copyRecursive(from, destPath);
            }
            sendJson(res, 200, { ok: true, path: destPath });
          } else if (route === '/api/webdav/list') {
            if (!body.url) { sendError(res, 400, 'Missing WebDAV URL'); return; }
            webdavList(body.url, body.username, body.password, function (werr, entries) {
              if (werr) { sendError(res, 502, werr.message); return; }
              sendJson(res, 200, { path: body.url, entries: entries });
            });
          } else if (route === '/api/webdav/session') {
            sessionCounter++;
            var id = 's' + sessionCounter + '-' + Date.now();
            webdavSessions[id] = {
              username: body.username || '', password: body.password || ''
            };
            sendJson(res, 200, { id: id });
          } else if (route === '/api/dlna/browse') {
            if (!body.controlUrl) { sendError(res, 400, 'Missing DLNA control URL'); return; }
            dlnaBrowse(body.controlUrl, body.objectId || '0', function (derr, entries) {
              if (derr) { sendError(res, 502, derr.message); return; }
              sendJson(res, 200, { entries: entries });
            });
          } else {
            sendError(res, 404, 'Unknown endpoint');
          }
        } catch (e2) {
          sendError(res, 500, e2.message, e2.code);
        }
      });
      return;
    }

    sendError(res, 404, 'Unknown endpoint');
  } catch (e) {
    var status = e.code === 'ENOENT' ? 404 : (e.code === 'EACCES' || e.code === 'EPERM') ? 403 : 500;
    sendError(res, status, e.message, e.code);
  }
}

function start() {
  if (started) return;
  started = true;
  server = http.createServer(handle);
  server.on('error', function (err) {
    // Port already in use usually means a previous launch is still
    // running, which is fine: the UI can talk to that instance.
    console.log('[filebrowser] service error: ' + err.message);
    started = false;
  });
  server.listen(PORT, '127.0.0.1', function () {
    console.log('[filebrowser] listening on 127.0.0.1:' + PORT);
  });
}

function stop() {
  if (server) {
    try { server.close(); } catch (e) { /* ignore */ }
    server = null;
  }
  started = false;
}

// TizenBrew loads the service file in its Node component. Starting at
// load time covers loaders that simply evaluate/require the file, and
// the exports cover loaders that call the module or onStart().
start();
module.exports = start;
module.exports.onStart = start;
module.exports.onStop = stop;
