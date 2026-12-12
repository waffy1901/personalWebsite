import { lstatSync, readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
// Resolve the lockfile-pinned parser beside this validator, never from the snapshot.
import { parse } from "../../../../main/node_modules/acorn/dist/acorn.mjs"
import { checkResumePreviews } from "../../../../main/scripts/resume-preview-assets.mjs"

// The review snapshot is immutable. Check each component before reading a file
// or walking a directory, including links that point back into the snapshot.
export function snapshotPath(root, file, directory = false) {
  const target = resolve(root, file)
  const name = relative(root, target)
  if (!name || isAbsolute(name) || name.split(sep).includes("..")) {
    throw new Error("Expected an input inside the snapshot")
  }
  let current = resolve(root)
  for (const part of name.split(sep)) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break // Let the caller report missing assets using its own policy.
    if (stat.isSymbolicLink()) throw new Error(`Refusing symbolic link in ${name}`)
    if (current === target && !directory && !stat.isFile()) throw new Error(`Expected a file at ${name}`)
  }
  return target
}

function literal(node) {
  if (node?.type === "Literal" && (typeof node.value === "string" || Number.isFinite(node.value))) {
    return node.value
  }
  if (node?.type === "ArrayExpression") return node.elements.map(literal)
  if (node?.type === "ObjectExpression") {
    const result = Object.create(null)
    for (const prop of node.properties) {
      if (prop.type !== "Property" || prop.kind !== "init" || prop.method || prop.shorthand || prop.computed) {
        throw new Error("Expected a plain object property")
      }
      const key = prop.key.type === "Identifier" ? prop.key.name : prop.key.value
      if (typeof key !== "string" || key === "__proto__" || Object.hasOwn(result, key)) {
        throw new Error("Invalid or duplicate object key")
      }
      result[key] = literal(prop.value)
    }
    return result
  }
  throw new Error("Expected a literal string, number, object or array")
}

// Ignore formatting and source locations when recognizing the derived srcset.
// Any different expression requires a separate review, never evaluation.
const parserOptions = { sourceType: "module", ecmaVersion: "latest" }
const syntax = (node) => JSON.stringify(node, (key, value) =>
  ["start", "end", "raw"].includes(key) ? undefined : value)
const srcSet = parse('resumePreviewVariants.map(({ src, width }) => `${src} ${width}w`).join(", ")', parserOptions)
const srcSetSyntax = syntax(srcSet.body[0].expression)

function readExport(root, file, name) {
  try {
    const source = readFileSync(snapshotPath(root, file), "utf8")
    const { body } = parse(source, parserOptions)
    let value
    for (const statement of body) {
      const declaration = statement.declaration
      if (statement.type !== "ExportNamedDeclaration" || declaration?.kind !== "const") {
        throw new Error("Only exported constants are supported")
      }
      for (const { id, init } of declaration.declarations) {
        if (id.name === name) {
          value = literal(init)
        } else if (name === "resumePreviewVariants" && id.name === "resumePreviewSizes" && typeof init.value === "string") {
          continue
        } else if (name === "resumePreviewVariants" && id.name === "resumePreviewSrcSet" && syntax(init) === srcSetSyntax) {
          if (value === undefined) throw new Error("resumePreviewVariants must be declared before resumePreviewSrcSet")
        } else {
          throw new Error("Unsupported export or expression")
        }
      }
    }
    if (value === undefined) throw new Error("Missing export")
    return value
  } catch (error) {
    throw new Error(`${file} (${name}): ${error.message}`)
  }
}

function validateFields(value, shape, path) {
  if (shape === "text") {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${path} must contain text`)
  } else if (Array.isArray(shape)) {
    if (!Array.isArray(value) || !value.length) throw new Error(`${path} must be a non-empty array`)
    value.forEach((item, index) => validateFields(item, shape[0], `${path}[${index}]`))
  } else {
    for (const [key, field] of Object.entries(shape)) validateFields(value?.[key], field, `${path}.${key}`)
  }
}

export function readResumeDocument(root) {
  const document = readExport(root, "main/src/data/resume.mjs", "resumeDocument")
  validateFields(document, {
    name: "text",
    contact: [{ text: "text", href: "text" }],
    education: [{ institution: "text", location: "text", date: "text", degree: "text", honors: "text" }],
    experience: [{ company: "text", location: "text", roles: [{ title: "text", date: "text", bullets: ["text"] }] }],
    projects: [{ name: "text", technologies: "text", bullets: ["text"] }],
    skills: [{ label: "text", value: "text" }],
  }, "resumeDocument")
  return document
}

export function checkSnapshotPreviews(root) {
  const variants = readExport(root, "main/src/data/resume-preview.mjs", "resumePreviewVariants")
  if (!Array.isArray(variants) || !variants.length) throw new Error("resumePreviewVariants must be a non-empty array")
  const seen = new Set()
  for (const [index, variant] of variants.entries()) {
    if (typeof variant?.src !== "string" || !/^\/resume-preview(?:-\d+)?\.webp$/.test(variant.src) ||
        seen.has(variant.src) || ![variant.width, variant.height, variant.maxBytes].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new Error(`Invalid resumePreviewVariants[${index}] path, dimensions or byte ceiling`)
    }
    seen.add(variant.src)
    snapshotPath(root, "main/public" + variant.src)
  }
  return checkResumePreviews(join(root, "main/public"), variants)
}
