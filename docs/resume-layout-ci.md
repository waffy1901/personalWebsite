# Resume layout and preview validation

The required `Validate portfolio surfaces` job compares the checked-out PR merge with its first parent. Changes to resume data, the layout reference or source PDF fixture, resume generation and validation scripts, public PDF or previews, or the integrity workflow select the PDF and preview checks. Git evaluates deletions and both paths of a rename. An unrelated PR skips the renderer setup and comparison. The job still runs its regular checks, including the resume asset check. Manual workflow runs always select the comparator.

The comparator verifies the reference fixture's SHA-256, the PDF's physical lines and section rule geometry, and each preview's dimensions and decoded pixels. A line or geometry error, invalid image, missing asset, tool failure, or failed regression fixture blocks the job. Same-size pixel differences are advisory in Actions while the hosted renderer baseline is established. The command reports each affected preview, and local runs remain strict by default.

## Runner versions

The job uses Ubuntu 24.04 x86-64, Node `22.22.3`, and Python `3.12.14`. The [Python wheel lock](../main/scripts/resume-layout-requirements.txt) pins pdfplumber, Pillow, and their transitive wheels by version and hash. The [workflow](../.github/workflows/portfolio-integrity.yml) verifies both Poppler Debian packages at version `24.02.0-1ubuntu9.11` against their published checksums from the [Ubuntu archive snapshot](https://snapshot.ubuntu.com/) dated `20261215T000000Z`. The packages are unpacked into the runner's temporary directory, and the comparison step records the Python, Node, and `pdftoppm` versions.

## Pillow 13.1.0

The temporary [Dependabot configuration](../.github/dependabot.yml) checks PyPI
for Pillow 13.1.0 every day at 9:30 a.m. New York time. It targets only that
release for version updates. Dependabot can include hashes for several release
files. Before merging, check that the proposal includes the PyPI SHA-256 for
the CPython 3.12 Linux x86-64 wheel and that `Validate portfolio surfaces`
passes its binary-only, hash-checked install and preview checks. Remove the
temporary pip entry after the upgrade lands.

## Local checks

From the repository root, with Node, Poppler, pdfplumber, and Pillow available, run the local checks with the following commands.

```bash
python3 -B main/scripts/test_resume_layout_selection.py
python3 -B main/scripts/test_resume_layout.py
python3 main/scripts/check-resume-layout.py --assets
```

## Hosted baseline

Record the workflow run URLs, tested merge SHA, runner image version, tool versions, and preview result for at least two separate hosted attempts with the same known-good PDF and previews. Both attempts should report `All previews match the final PDF pixels` with no preview warnings. Repeat the baseline after changing a renderer or dependency pin. On a hosted test PR, verify a geometry regression fails the job and a same-size preview substitution names the changed file while the pixel advisory is enabled. A separate reviewed workflow change can remove `--warn-pixel-mismatch` once these checks establish stable equality.
