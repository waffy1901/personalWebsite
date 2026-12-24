import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url))
const bundledExifTool = path.join(repositoryRoot, "node_modules/exiftool-vendored.pl/bin/exiftool")
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex")
const imageExtensions = new Set([
  ".apng", ".avif", ".bmp", ".cur", ".dib", ".dng", ".gif", ".heic", ".heif",
  ".icns", ".ico", ".j2c", ".j2k", ".jfif", ".jp2", ".jpe", ".jpeg", ".jpg",
  ".jpm", ".jpx", ".jxl", ".jxr", ".png", ".psd", ".svg", ".svgz", ".tif",
  ".tiff", ".webp",
])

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

function collectImages(root, directory, images) {
  for (const entry of readDirectory(root, directory)) {
    const relative = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`Symbolic link in image source tree ${JSON.stringify(relative)}`)
    }
    if (entry.isDirectory()) {
      collectImages(root, relative, images)
    } else if (imageExtensions.has(path.extname(entry.name).toLowerCase())) {
      if (!entry.isFile()) {
        throw new Error(`Expected a regular image file at ${JSON.stringify(relative)}`)
      }
      images.push(relative)
    }
  }
}

function readImageMetadata(exiftool, imagePath, input) {
  // Keep duplicate and embedded tags, including partial GPS records.
  const run = spawnSync(exiftool, [
    "-config", "", "-j", "-G1:4", "-a", "-u", "-ee",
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

function scanImage(exiftool, imagePath) {
  if (path.extname(imagePath).toLowerCase() === ".svgz") {
    let svg
    try {
      svg = gunzipSync(fs.readFileSync(imagePath), { maxOutputLength: 64 * 1024 * 1024 })
    } catch {
      return null
    }
    const metadata = readImageMetadata(exiftool, "-", svg)
    return metadata?.type === "SVG" ? metadata : null
  }

  const metadata = readImageMetadata(exiftool, imagePath)
  if (!metadata || metadata.hasGps || !["ICO", "CUR"].includes(metadata.type)) {
    return metadata
  }

  // ExifTool inspects the icon directory, so check embedded PNG images too.
  let icon
  try {
    icon = fs.readFileSync(imagePath)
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
