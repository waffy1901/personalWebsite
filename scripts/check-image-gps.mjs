import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { SaxesParser } from "saxes"

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url))
const bundledExifTool = path.join(repositoryRoot, "node_modules/exiftool-vendored.pl/bin/exiftool")
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex")
const maxSvgBytes = 64 * 1024 * 1024
const maxInlineImages = 32
const imageExtensions = new Set([
  ".apng", ".avif", ".bmp", ".cur", ".dib", ".dng", ".gif", ".heic", ".heif",
  ".icns", ".ico", ".j2c", ".j2k", ".jfif", ".jp2", ".jpe", ".jpeg", ".jpg",
  ".jpm", ".jpx", ".jxl", ".jxr", ".png", ".psd", ".svg", ".svgz", ".tif",
  ".tiff", ".webp",
])
const imageSignatures = [
  "ffd8ff", // JPEG
  "474946383761", "474946383961", // GIF
  "49492a00", "4d4d002a", "49492b00", "4d4d002b", // TIFF and BigTIFF
  "00000100", "00000200", // ICO and CUR
  "69636e73", "3842505300", // ICNS and PSD
  "ff4fff51", "0000000c6a5020200d0a870a", // JPEG 2000
  "ff0a", "0000000c4a584c200d0a870a", // JPEG XL
  "4949bc01", // JPEG XR
].map((hex) => Buffer.from(hex, "hex"))

function readDirectory(root, relative) {
  const directory = path.join(root, relative)
  try {
    if (fs.lstatSync(directory).isDirectory()) {
      return fs.readdirSync(directory, { withFileTypes: true })
    }
  } catch {
    throw new Error(`Cannot read image source directory ${JSON.stringify(relative)}`)
  }
  throw new Error(`Expected a regular image source directory at ${JSON.stringify(relative)}`)
}

function imageExtension(name) {
  // ExifTool and editors can keep a backup next to the rewritten image.
  return path.extname(name.toLowerCase().replace(/(?:_original|\.bak|~)$/, ""))
}

function hasBinaryImageHeader(bytes) {
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature)
    || imageSignatures.some((signature) => bytes.subarray(0, signature.length).equals(signature))) {
    return true
  }
  const prefix = bytes.toString("latin1", 0, 16)
  return (prefix.startsWith("RIFF") && prefix.startsWith("WEBP", 8))
    || (prefix.startsWith("BM") && prefix.startsWith("\0\0\0\0", 6))
    || /^ftyp(?:avif|avis|heic|heix|hevc|hevx|mif1|msf1|jp2 |jpx |jpm )/.test(prefix.slice(4))
}

function hasSvgRoot(fd, bytes) {
  if (!/^\s*(?:<|$)/.test(bytes.toString("utf8"))) return false

  // Read past declarations and comments without rewriting them. Only the first
  // element counts, since other documents can contain an inline SVG.
  const parser = new SaxesParser()
  const decoder = new TextDecoder()
  let isSvg
  parser.on("opentagstart", ({ name }) => { isSvg ??= /(?:^|:)svg$/i.test(name) })
  parser.on("error", () => { isSvg ??= false })
  const chunk = Buffer.alloc(4096)
  let total = 0
  while (bytes.length) {
    total += bytes.length
    if (total > maxSvgBytes) throw new Error("XML header exceeds the SVG size limit")
    parser.write(decoder.decode(bytes, { stream: true }))
    if (isSvg !== undefined) return isSvg
    bytes = chunk.subarray(0, fs.readSync(fd, chunk))
  }
  return false
}

function hasImageSignature(root, relative) {
  const header = Buffer.alloc(1024)
  try {
    const fd = fs.openSync(path.join(root, relative), "r")
    try {
      const bytes = header.subarray(0, fs.readSync(fd, header))
      return hasBinaryImageHeader(bytes) || hasSvgRoot(fd, bytes)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    throw new Error(`Cannot read file header in ${JSON.stringify(relative)}`)
  }
}

function collectImages(root, directory, images) {
  for (const entry of readDirectory(root, directory)) {
    const relative = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`Symbolic link in image source tree ${JSON.stringify(relative)}`)
    }
    if (entry.isDirectory()) {
      collectImages(root, relative, images)
      continue
    }
    if (!entry.isFile()) {
      throw new Error(`Expected a regular file at ${JSON.stringify(relative)}`)
    }
    if (imageExtensions.has(imageExtension(entry.name)) || hasImageSignature(root, relative)) {
      images.push(relative)
    }
  }
}

function readImageMetadata(exiftool, imagePath, input) {
  // -U also traverses SVG groups that -u skips, including nested XMP metadata.
  const run = spawnSync(exiftool, [
    "-config", "", "-j", "-G1:4", "-a", "-U", "-ee",
    "-FileType", "-MIMEType", "-Warning", "-Error", "-GPS:all", "-*GPS*", imagePath,
  ], { encoding: "utf8", input, timeout: 15_000 })

  if (["ENOENT", "EACCES", "ENOEXEC"].includes(run.error?.code)) {
    throw new Error("Cannot start the locked ExifTool. Install root dependencies and Perl.")
  }
  // ExifTool diagnostics and metadata can contain private values.
  try {
    const records = JSON.parse(run.stdout)
    const metadata = records[0]
    if (!run.error && run.status === 0 && run.stderr === "" && records.length === 1
      && metadata?.SourceFile === imagePath && typeof metadata["File:FileType"] === "string"
      && metadata["File:MIMEType"]?.startsWith("image/")
      && !Object.keys(metadata).some((tag) => /:(Warning|Error)$/.test(tag))) {
      return {
        type: metadata["File:FileType"],
        hasGps: Object.keys(metadata).some((tag) => /gps/i.test(tag)),
      }
    }
  } catch {
    // An unparseable response does not prove that an image is GPS-free.
  }
  return null
}

// ExifTool reads SVG metadata but does not inspect images inside data URLs.
// Parse XML first so character references and namespaced attributes work.
function inlineImages(svg, budget) {
  const images = []
  const parser = new SaxesParser()
  function rejectUninspectedData(value) {
    if (/data:image\/|url\(\s*["']?data:/i.test(value)) throw new Error("Unsupported inline image")
  }
  parser.on("attribute", ({ name, value }) => {
    const url = value.trim().replace(/[\t\n\r]/g, "")
    if (!/(^|:)(href|src)$/i.test(name) || !/^data:/i.test(url)) {
      rejectUninspectedData(url)
      return
    }
    if (--budget.remaining < 0) throw new Error("Too many inline images")
    const comma = url.indexOf(",")
    if (comma < 0 || !/;base64$/i.test(url.slice(0, comma))) throw new Error("Unsupported data URL")
    const encoded = decodeURIComponent(url.slice(comma + 1)).replace(/\s/g, "")
    if (!/^[a-z0-9+/]+={0,2}$/i.test(encoded) || encoded.length % 4 === 1) {
      throw new Error("Invalid image data")
    }
    images.push(Buffer.from(encoded, "base64"))
  })
  parser.on("text", rejectUninspectedData)
  parser.on("cdata", rejectUninspectedData)
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(svg)).close()
  return images
}

function scanImage(exiftool, imagePath, input, budget = { remaining: maxInlineImages }) {
  const compressed = imageExtension(imagePath) === ".svgz"
  if (compressed) {
    try {
      if (fs.statSync(imagePath).size > maxSvgBytes) return null
      input = gunzipSync(fs.readFileSync(imagePath), { maxOutputLength: maxSvgBytes })
    } catch {
      return null
    }
  }

  const metadata = readImageMetadata(exiftool, input ? "-" : imagePath, input)
  if (!metadata || (compressed && metadata.type !== "SVG")) return null
  if (metadata.hasGps) return metadata
  if (metadata.type === "SVG") {
    let images
    try {
      if (!input && fs.statSync(imagePath).size > maxSvgBytes) return null
      images = inlineImages(input ?? fs.readFileSync(imagePath), budget)
    } catch {
      // XML and URL parsing errors can include the original payload.
      return null
    }
    for (const image of images) {
      const embedded = scanImage(exiftool, "-", image, budget)
      if (!embedded || embedded.hasGps) return embedded
    }
    return metadata
  }
  if (!["ICO", "CUR"].includes(metadata.type)) return metadata

  // ExifTool inspects the icon directory, so check embedded PNG images too.
  let icon
  try {
    icon = input ?? fs.readFileSync(imagePath)
  } catch {
    return null
  }
  if (icon.length < 6) return null
  const count = icon.readUInt16LE(4)
  const directoryEnd = 6 + count * 16
  if (count === 0 || directoryEnd > icon.length) return null

  for (let entry = 6; entry < directoryEnd; entry += 16) {
    const length = icon.readUInt32LE(entry + 8)
    const offset = icon.readUInt32LE(entry + 12)
    if (length === 0 || offset < directoryEnd || offset + length > icon.length) return null
    const image = icon.subarray(offset, offset + length)
    if (image.subarray(0, pngSignature.length).equals(pngSignature)) {
      const embedded = readImageMetadata(exiftool, "-", image)
      if (!embedded || embedded.hasGps) return embedded
    }
  }
  return metadata
}

export function checkImageGps({ root = repositoryRoot, exiftool = bundledExifTool } = {}) {
  root = path.resolve(root)
  const images = []
  readDirectory(root, "main")
  for (const directory of ["main/public", "main/src"]) {
    collectImages(root, directory, images)
  }
  if (images.length === 0) throw new Error("No portfolio images found")

  const failures = []
  for (const relative of images.sort()) {
    const metadata = scanImage(exiftool, path.join(root, relative))
    if (!metadata) {
      failures.push(`Could not read image metadata in ${JSON.stringify(relative)}`)
    } else if (metadata.hasGps) {
      failures.push(`GPS metadata found in ${JSON.stringify(relative)}`)
    }
  }
  return { count: images.length, failures }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length && (args.length !== 2 || args[0] !== "--root" || !args[1])) {
      throw new Error("Usage: node scripts/check-image-gps.mjs [--root DIRECTORY]")
    }
    const { count, failures } = checkImageGps({ root: args[1] })
    if (failures.length > 0) {
      console.error(`Image GPS check FAIL\n${failures.join("\n")}`)
      process.exitCode = 1
    } else {
      console.log(`Image GPS check PASS (${count} images checked)`)
    }
  } catch (error) {
    console.error(`Image GPS check FAIL: ${error.message}`)
    process.exitCode = 1
  }
}
