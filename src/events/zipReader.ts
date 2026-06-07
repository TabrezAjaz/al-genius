/**
 * Minimal ZIP archive reader for AL .app symbol packages.
 *
 * BC's .app files are standard ZIP archives prefixed with a 40-byte AL
 * header (magic + version + reserved). After the header, the file is
 * a regular ZIP. We only need to:
 *   1. Locate the End-Of-Central-Directory record (EOCD).
 *   2. Walk the Central Directory to find a single named entry (typically
 *      "SymbolReference.json").
 *   3. Seek to the entry's Local File Header, skip it, and inflate the
 *      compressed data with Node's built-in zlib.
 *
 * Limitations (acceptable for AL .app files):
 *   - Only `store` (method 0) and `deflate` (method 8) compression.
 *   - No encryption, no ZIP64, no multi-disk, no CRC validation.
 */

import * as zlib from 'zlib';

/** AL .app files start with this many bytes of platform header before the ZIP. */
const AL_APP_HEADER_LEN = 40;

const SIG_EOCD  = 0x06054b50;
const SIG_CDIR  = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

interface CentralDirEntry {
    fileName: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
}

/**
 * List every file name inside the .app archive (mostly useful for
 * debugging / discovery). Returns names verbatim from the central
 * directory, forward-slash separated.
 */
export function listAppEntries(appBytes: Uint8Array): string[] {
    const zipBytes = stripAlHeader(appBytes);
    const entries = readCentralDirectory(zipBytes);
    return entries.map(e => e.fileName);
}

/**
 * Read a specific file out of an .app archive as a UTF-8 string.
 * Returns undefined when the entry is missing OR uses an unsupported
 * compression method.
 */
export function readAppFile(appBytes: Uint8Array, fileName: string): string | undefined {
    const zipBytes = stripAlHeader(appBytes);
    const entries = readCentralDirectory(zipBytes);
    const entry = entries.find(e => e.fileName.toLowerCase() === fileName.toLowerCase());
    if (!entry) { return undefined; }
    const data = extractEntry(zipBytes, entry);
    if (!data) { return undefined; }
    return Buffer.from(data).toString('utf8');
}

/** Skip the 40-byte AL platform header and return the remaining ZIP bytes. */
function stripAlHeader(appBytes: Uint8Array): Uint8Array {
    if (appBytes.length <= AL_APP_HEADER_LEN) {
        throw new Error('AL .app file is too small to contain a ZIP archive.');
    }
    return appBytes.subarray(AL_APP_HEADER_LEN);
}

/**
 * Walk backwards from the end of the file to find the End-Of-Central-Directory
 * record. ZIP allows an optional comment up to 65535 bytes after EOCD, so we
 * scan up to ~65557 bytes from the end looking for the signature.
 */
function findEOCD(zipBytes: Uint8Array): number {
    const minOffset = Math.max(0, zipBytes.length - (22 + 0xFFFF));
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    for (let i = zipBytes.length - 22; i >= minOffset; i--) {
        if (view.getUint32(i, true) === SIG_EOCD) { return i; }
    }
    throw new Error('ZIP End-Of-Central-Directory record not found.');
}

function readCentralDirectory(zipBytes: Uint8Array): CentralDirEntry[] {
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    const eocd = findEOCD(zipBytes);

    const cdSize   = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);

    const entries: CentralDirEntry[] = [];
    let cursor = cdOffset;
    const cdEnd = cdOffset + cdSize;

    while (cursor + 46 <= cdEnd && cursor + 46 <= zipBytes.length) {
        const sig = view.getUint32(cursor, true);
        if (sig !== SIG_CDIR) { break; }

        const compressionMethod = view.getUint16(cursor + 10, true);
        const compressedSize    = view.getUint32(cursor + 20, true);
        const uncompressedSize  = view.getUint32(cursor + 24, true);
        const nameLen           = view.getUint16(cursor + 28, true);
        const extraLen          = view.getUint16(cursor + 30, true);
        const commentLen        = view.getUint16(cursor + 32, true);
        const localHeaderOffset = view.getUint32(cursor + 42, true);

        const nameStart = cursor + 46;
        const fileName  = Buffer.from(zipBytes.subarray(nameStart, nameStart + nameLen)).toString('utf8');

        entries.push({
            fileName,
            compressionMethod,
            compressedSize,
            uncompressedSize,
            localHeaderOffset
        });

        cursor = nameStart + nameLen + extraLen + commentLen;
    }
    return entries;
}

/**
 * Read the local file header at the entry's offset, then inflate or pass
 * through the compressed payload according to the compression method.
 * Returns undefined on unsupported compression.
 */
function extractEntry(zipBytes: Uint8Array, entry: CentralDirEntry): Uint8Array | undefined {
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    const lh = entry.localHeaderOffset;
    if (lh + 30 > zipBytes.length) { return undefined; }
    const sig = view.getUint32(lh, true);
    if (sig !== SIG_LOCAL) { return undefined; }

    const nameLen  = view.getUint16(lh + 26, true);
    const extraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + nameLen + extraLen;
    const dataEnd   = dataStart + entry.compressedSize;
    if (dataEnd > zipBytes.length) { return undefined; }
    const compressed = zipBytes.subarray(dataStart, dataEnd);

    if (entry.compressionMethod === 0) {
        // Stored - no compression.
        return compressed;
    }
    if (entry.compressionMethod === 8) {
        // Deflated - use raw inflate (no zlib header / footer).
        try {
            return zlib.inflateRawSync(compressed);
        } catch {
            return undefined;
        }
    }
    return undefined;
}
