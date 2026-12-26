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
const gpsMetadata = `<metadata>
  <x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSMapDatum="${privateValue}"/>
  </rdf:RDF></x:xmpmeta></metadata>`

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
  const taggedSvg = `<svg xmlns="http://www.w3.org/2000/svg">${gpsMetadata}</svg>`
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

test("rejects only GPS-tagged XMP inside SVG and SVGZ groups", (t) => {
  const f = fixture(t)
  const tagged = `<svg xmlns="http://www.w3.org/2000/svg"><g>${gpsMetadata}</g></svg>`
  const clean = tagged.replace("exif:GPSMapDatum", "exif:UserComment")
  f.write("main/public/clean.svg", clean)
  f.write("main/public/clean.svgz", gzipSync(clean))
  f.write("main/public/group.svg", tagged)
  f.write("main/public/group.svgz", gzipSync(tagged))

  const result = f.run()
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.equal(result.stderr, [
    "Image GPS check FAIL",
    'GPS metadata found in "main/public/group.svg"',
    'GPS metadata found in "main/public/group.svgz"',
    "",
  ].join("\n"))
})

test("checks the GPS-tagged backup left by a default ExifTool rewrite", (t) => {
  const f = fixture(t)
  const image = f.write("main/public/photo.jpg", jpeg, `-GPS:GPSMapDatum=${privateValue}`)
  const rewrite = spawnSync(exiftool, ["-config", "", "-GPS:all=", image])
  assert.equal(rewrite.status, 0)

  const result = f.run()
  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'Image GPS check FAIL\nGPS metadata found in "main/public/photo.jpg_original"\n')
})

test("checks binary image signatures regardless of extension and rejects malformed backups", (t) => {
  const f = fixture(t)
  for (const [relative, bytes] of [
    ["main/public/photo.txt", jpeg],
    ["main/src/nested/pixel", png],
    ["main/public/pixel.bin", webp],
  ]) {
    const original = f.write("outside/image", bytes, `-XMP-exif:GPSMapDatum=${privateValue}`)
    f.write(relative, fs.readFileSync(original))
  }
  f.write("main/public/broken.JPG_ORIGINAL", privateValue)

  const result = f.run()
  assert.equal(result.status, 1)
  assert.equal(result.stderr, [
    "Image GPS check FAIL",
    'Could not read image metadata in "main/public/broken.JPG_ORIGINAL"',
    'GPS metadata found in "main/public/photo.txt"',
    'GPS metadata found in "main/public/pixel.bin"',
    'GPS metadata found in "main/src/nested/pixel"',
    "",
  ].join("\n"))
})

test("counts clean image backups and renamed images but skips ordinary assets", (t) => {
  const f = fixture(t)
  f.write("main/public/photo.jpg_original", jpeg)
  f.write("main/src/nested/pixel", png)
  f.write("main/public/clean.txt", jpeg)
  f.write("main/public/resume.pdf", "%PDF-1.7\n")
  f.write("main/public/index.html", "<!doctype html><html><body><svg/></body></html>")
  f.write("main/public/feed.xml", '<?xml version="1.0"?><feed><svg/></feed>')
  f.write("main/public/notes.xml", "<!-- <svg/> --><notes/>")
  f.write("main/src/index.js", "const header = 'RIFF....WEBP'")

  assert.deepEqual(checkImageGps({ root: f.root }), { count: 3, failures: [] })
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

function svgWithImages(content) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
    <image href="data:image/png;base64,${png.toString("base64")}"/>
    ${content}
  </svg>`)
}

test("accepts clean inline JPEGs in SVG and compressed SVG backups", (t) => {
  const f = fixture(t)
  const svg = svgWithImages(`<image xlink:href="data:image/jpeg;base64,${jpeg.toString("base64")}"/>`)
  f.write("main/src/clean.svg", svg)
  f.write("main/public/clean.svgz", gzipSync(svg))
  f.write("main/public/clean.svgz_original", gzipSync(svg))
  assert.deepEqual(checkImageGps({ root: f.root }), { count: 3, failures: [] })
})

test("rejects GPS inside inline JPEGs in SVG, SVGZ and nested SVG without logging their data", (t) => {
  const f = fixture(t)
  const tagged = f.write("outside/tagged.jpg", jpeg, `-GPS:GPSMapDatum=${privateValue}`)
  const encoded = fs.readFileSync(tagged).toString("base64")
  const svg = svgWithImages(`<image xlink:href="data:image/jpeg;base64,${encoded}"/>`)
  f.write("main/public/inline.svg", svg)
  f.write("main/public/inline.svgz", gzipSync(svg))
  f.write("main/public/long-comment.data", `<!-- ${"Exported by Inkscape ".repeat(64)}-->\n${svg}`)
  f.write("main/public/renamed.data", Buffer.concat([Buffer.from('<?xml version="1.0"?>\n'), svg]))
  const prolog = '<?xml version="1.0" encoding="UTF-8"?>\n<!-- Created with Inkscape -->\n'
  f.write("main/public/photo.svg.bak", prolog + svg)
  f.write("main/public/photo.data", prolog + "<!-- Exported for web -->\n" + svg)
  f.write("main/src/escaped.svg", svgWithImages(
    `<image href='d&#97;ta:image/jpeg;base64,${encoded.slice(0, 32)}&#10;${encoded.slice(32)}'/>`,
  ))
  f.write("main/src/nested.svg", svgWithImages(
    `<image href="data:image/svg+xml;base64,${svg.toString("base64")}"/>`,
  ))
  const result = f.run()
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.equal(result.stderr, [
    "Image GPS check FAIL",
    'GPS metadata found in "main/public/inline.svg"',
    'GPS metadata found in "main/public/inline.svgz"',
    'GPS metadata found in "main/public/long-comment.data"',
    'GPS metadata found in "main/public/photo.data"',
    'GPS metadata found in "main/public/photo.svg.bak"',
    'GPS metadata found in "main/public/renamed.data"',
    'GPS metadata found in "main/src/escaped.svg"',
    'GPS metadata found in "main/src/nested.svg"',
    "",
  ].join("\n"))
})

test("fails closed on malformed, unsupported or excessive inline images", (t) => {
  const f = fixture(t)
  f.write("main/src/broken.svg", svgWithImages(`<image href="data:image/jpeg;base64,${privateValue}"/>`))
  f.write("main/src/style.svg", svgWithImages(`<style>rect { fill: url(data:image/png;base64,${privateValue}) }</style>`))
  f.write("main/src/many.svg", svgWithImages(`<image href="data:image/png;base64,${png.toString("base64")}"/>`.repeat(32)))
  assert.deepEqual(checkImageGps({ root: f.root }).failures, [
    'Could not read image metadata in "main/src/broken.svg"',
    'Could not read image metadata in "main/src/many.svg"',
    'Could not read image metadata in "main/src/style.svg"',
  ])
})
