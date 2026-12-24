import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { checkImageGps } from "./check-image-gps.mjs"

const cli = fileURLToPath(new URL("./check-image-gps.mjs", import.meta.url))
const exiftool = fileURLToPath(new URL("../node_modules/exiftool-vendored.pl/bin/exiftool", import.meta.url))

// Synthetic one-pixel images with no identifying content.
const jpeg = Buffer.from(`
  /9j/4AAQSkZJRgABAQAASABIAAD/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL
  /8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0
  NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5
  usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL
  /8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygp
  KjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3
  uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYI
  CggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQ
  EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwAooooA/9k=`, "base64")
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaGgAAAMEAYFL09IQAAAAAElFTkSuQmCC", "base64")
const webp = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAABQAQCdASoBAAEAAgA0JaQABHQAAORAAAA=", "base64")
const privateValue = "synthetic-gps-metadata-fixture"

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image gps "))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const directory of ["main/src", "main/public"]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true })
  }
  return {
    root,
    write(relative, bytes, ...tags) {
      const imagePath = path.join(root, relative)
      fs.mkdirSync(path.dirname(imagePath), { recursive: true })
      fs.writeFileSync(imagePath, bytes)
      if (tags.length) {
        const result = spawnSync(exiftool, ["-config", "", "-overwrite_original", ...tags, imagePath])
        assert.equal(result.status, 0, result.stderr?.toString())
        assert.match(result.stdout.toString(), /1 image files? updated/)
      }
      return imagePath
    },
    run() {
      return spawnSync(process.execPath, [cli, "--root", root], { encoding: "utf8" })
    },
  }
}

test("accepts clean images and benign EXIF even when a value mentions GPS", (t) => {
  const f = fixture(t)
  f.write("main/src/nested/clean image.JPG", jpeg, "-EXIF:ImageDescription=No GPS in this fixture")
  f.write("main/public/clean.webp", webp)
  f.write("main/public/clean.png", png)
  f.write("main/src/clean.svgz", gzipSync('<svg xmlns="http://www.w3.org/2000/svg"/>'))
  f.write("main/public/readme.txt", "Excluded from the image inventory")

  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /PASS \(4 images checked\)/)
})

test("rejects partial or zero GPS EXIF and XMP, including PNG payloads in icons", (t) => {
  const f = fixture(t)
  const paths = [
    "main/src/unbudgeted/partial.JPG",
    "main/public/nested/zero.WEBP",
    "main/public/metadata.png",
    "main/src/embedded.ico",
    "main/src/gps.svg",
    "main/public/gps.svgz",
  ]
  f.write(paths[0], jpeg, `-GPS:GPSMapDatum=${privateValue}`)
  f.write(paths[1], webp, "-GPS:GPSLatitude=0")
  const taggedPng = f.write(paths[2], png, `-XMP-exif:GPSMapDatum=${privateValue}`)
  const payload = fs.readFileSync(taggedPng)
  const directory = Buffer.from("00000100010001010000010020000000000016000000", "hex")
  directory.writeUInt32LE(payload.length, 14)
  f.write(paths[3], Buffer.concat([directory, payload]))
  const taggedSvg = `<svg xmlns="http://www.w3.org/2000/svg"><metadata>
    <x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSMapDatum="${privateValue}"/>
    </rdf:RDF></x:xmpmeta></metadata></svg>`
  f.write(paths[4], taggedSvg)
  f.write(paths[5], gzipSync(taggedSvg))

  const result = f.run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Image GPS check FAIL/)
  for (const relative of paths) {
    assert.ok(result.stderr.includes(`GPS metadata found in "${relative}"`), result.stderr)
  }
  assert.ok(!result.stderr.includes(privateValue))
  assert.equal(result.stdout, "")
})

test("fails closed on empty inventory, unreadable metadata and an unavailable parser", (t) => {
  const f = fixture(t)
  assert.throws(() => checkImageGps({ root: f.root }), /No portfolio images found/)
  f.write("main/public/broken.jpeg", "Not an image")
  const result = f.run()
  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'Image GPS check FAIL\nCould not read image metadata in "main/public/broken.jpeg"\n')
  assert.throws(() => checkImageGps({ root: f.root, exiftool: path.join(f.root, "missing") }), /Cannot start the locked ExifTool/)
})

test("rejects symlinks before inspecting image metadata", (t) => {
  const f = fixture(t)
  const outside = f.write("outside/pixel.png", png)
  fs.symlinkSync(outside, path.join(f.root, "main/public/linked.png"))
  assert.throws(() => checkImageGps({ root: f.root }), /Symbolic link in image source tree "main\/public\/linked.png"/)
})
