'use strict';

const zlib = require('node:zlib');

// ---------------------------------------------------------------------------
//  Just enough ZIP to pull one file out of an archive.
//
//  GitHub refuses a bare .dll if it is dropped into the release description
//  box - that path is a comment attachment, and comment attachments have an
//  allow-list. Release assets accept anything, but people hit the wrong drop
//  zone, so accepting a zip as well makes the upload step forgiving.
//
//  Written out rather than pulling in a zip library: the launcher ships to end
//  users, and every dependency is another thing that can break an install for
//  someone. Reads the central directory, which is the authoritative index -
//  scanning for local headers gets confused by data descriptors.
// ---------------------------------------------------------------------------

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const STORED = 0;
const DEFLATED = 8;

/** The end-of-central-directory record sits last, after an optional comment. */
function findEocd(buf) {
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * Extracts the first entry matching `predicate`.
 * @returns {{name:string, data:Buffer}|null}
 */
function extract(buf, predicate) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('Not a zip file');

  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('Not a zip file (no central directory)');

  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);

  if (p === 0xffffffff || count === 0xffff) {
    throw new Error('Zip64 archives are not supported - upload a smaller zip');
  }

  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) {
      throw new Error('Corrupt zip central directory');
    }

    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);

    if (predicate(name)) {
      if (compSize === 0xffffffff) throw new Error('Zip64 entry is not supported');
      if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== LOCAL_SIG) {
        throw new Error(`Corrupt zip entry for ${name}`);
      }

      // The local header repeats the name and extra fields, and its extra
      // length often differs from the central directory's - so read it from
      // the local header rather than reusing the value above.
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const end = start + compSize;
      if (end > buf.length) throw new Error(`Zip entry ${name} is truncated`);

      const raw = buf.subarray(start, end);
      if (method === STORED) return { name, data: Buffer.from(raw) };
      if (method === DEFLATED) return { name, data: zlib.inflateRawSync(raw) };
      throw new Error(`Unsupported zip compression method ${method} for ${name}`);
    }

    p += 46 + nameLen + extraLen + commentLen;
  }

  return null;
}

/** Pulls out the first *.dll, ignoring folders and junk like __MACOSX. */
function extractDll(buf, preferred = 'Monolith.dll') {
  const clean = (n) => n.split('/').pop();
  const usable = (n) => !n.endsWith('/') && !n.startsWith('__MACOSX');

  return extract(buf, (n) => usable(n) && clean(n).toLowerCase() === preferred.toLowerCase())
      ?? extract(buf, (n) => usable(n) && clean(n).toLowerCase().endsWith('.dll'));
}

module.exports = { extract, extractDll };
