"""Collect the license texts of the Bun runtime, which `bun build --compile` puts into the backend executable.

Usage: python3 tools/bun-notices.py VERSION OUTPUT   (through bash tools/bun-notices.sh)

Bun publishes a list with links, LICENSE.md, and no texts. This reads that list, the library commits in
scripts/build/deps and Cargo.lock at the tag of VERSION, and downloads the license files of each project: at the exact
commit for a linked library, at the locked version for a crate, and as published now for the other projects, whose
versions Bun does not record. Fails when a project has no license text.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import date
import io
import json
from pathlib import Path
import re
import sys
import tarfile
import tempfile
import tomllib

import notices

RAW = "https://raw.githubusercontent.com"
NAMES = ("LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "license", "license.md", "License.txt", "COPYING",
         "COPYING.txt", "LICENSE-MIT", "LICENSE-MIT.txt", "LICENSE_MIT", "MIT-LICENSE.txt", "MIT-LICENSE", "LICENSE.mit",
         "LICENSE-APACHE", "LICENSE-BSD3", "LICENSE.chrome", "LICENSE.TXT", "NOTICE", "NOTICE.txt",
         "license.txt", "LICENSE-MIT.md", "acorn/LICENSE")
# WebKit keeps its texts below Source. The prebuilt WebKit contains ICU, whose version Bun does not name.
WEBKIT = ("Source/JavaScriptCore/COPYING.LIB", "Source/WebCore/LICENSE-APPLE", "Source/WebCore/LICENSE-LGPL-2",
          "Source/WebCore/LICENSE-LGPL-2.1")
ICU = ("unicode-org/icu", "maint/maint-78")


def github(repository: str, ref: str, directory: Path, names=NAMES) -> Path:
    notices.github(repository, ref, directory, names)
    if not any(directory.iterdir()):  # a tag object, which only the archive knows
        with tarfile.open(fileobj=io.BytesIO(notices.download(f"https://codeload.github.com/{repository}/tar.gz/{ref}"))) as archive:
            for member in archive:
                name = member.name.partition("/")[2]
                if member.isfile() and name in names:
                    (directory / f"LICENSE-{name}").write_bytes(archive.extractfile(member).read())
    return directory


def npm(name: str, directory: Path) -> tuple[str, Path]:
    package = json.loads(notices.download(f"https://registry.npmjs.org/{name.replace('/', '%2f')}/latest"))
    with tarfile.open(fileobj=io.BytesIO(notices.download(package["dist"]["tarball"]))) as archive:
        archive.extractall(directory, filter="data")
    [root] = directory.iterdir()
    return package["version"], root


def latest_crate(name: str) -> str:
    versions = map(json.loads, notices.download(f"https://index.crates.io/{name[:2]}/{name[2:4]}/{name}").splitlines())
    return [item["vers"] for item in versions if not item["yanked"] and "-" not in item["vers"]][-1]


def main(version: str, output: Path):
    tag = f"{RAW}/oven-sh/bun/bun-v{version}"
    listing = notices.download(f"{tag}/LICENSE.md").decode()
    work = Path(tempfile.mkdtemp())
    jobs = []  # (name, version, source, function that returns a directory)

    def add(name, version, source, collect):
        jobs.append((name, version, source, collect, work / str(len(jobs))))

    covered = {"webkit", "icu", "boringssl", "usockets", "uwebsockets"}
    index = notices.download(f"{tag}/scripts/build/deps/index.ts").decode()
    for module in re.findall(r'^import \{ \w+ \} from "\./([\w-]+)\.ts"', index, re.M):
        text = notices.download(f"{tag}/scripts/build/deps/{module}.ts").decode()
        repository = re.search(r'repo: "([^"]+)"', text)
        commit = re.search(r"commit: (\w+)", text)
        if module == "webkit":
            ref = re.search(r'WEBKIT_VERSION = "(\w+)"', text)[1]
            add("WebKit and JavaScriptCore", ref[:12], "https://github.com/oven-sh/WebKit",
                lambda at, ref=ref: github("oven-sh/WebKit", ref, at, WEBKIT))
        elif repository and commit:
            ref = re.search(rf'{commit[1]} = "(\w+)"', text)[1]
            covered |= {module, repository[1].split("/")[1].lower()}
            add(module, ref[:12], f"https://github.com/{repository[1]}",
                lambda at, name=repository[1], ref=ref: github(name, ref, at))
        elif "in-tree" not in text and "nodejs.org" not in text:  # SQLite is in the public domain; headers are not linked
            sys.exit(f"Error: cannot read scripts/build/deps/{module}.ts of Bun {version}; adapt tools/bun-notices.py")
    add("ICU", "78", "https://github.com/unicode-org/icu", lambda at: github(*ICU, at))
    for part in ("bun-usockets", "bun-uws"):
        add(part, version, f"https://github.com/oven-sh/bun/tree/bun-v{version}/packages/{part}",
            lambda at, part=part: github("oven-sh/bun", f"bun-v{version}/packages/{part}", at))
    for package in tomllib.loads(notices.download(f"{tag}/Cargo.lock").decode())["package"]:
        if package.get("source", "").startswith("registry+"):
            name, locked = package["name"], package["version"]
            add(f"crate {name}", locked, f"https://crates.io/crates/{name}",
                lambda at, name=name, locked=locked: notices.crate(name, locked, at))
    seen = set()
    for url in re.findall(r"\]\((https?://[^)\s]+)\)", listing):
        if match := re.match(r"https://github\.com/([^/]+/[^/#]+)", url):
            name = match[1].removesuffix(".git")
            if name.lower() not in seen and name.split("/")[1].lower() not in covered:
                seen.add(name.lower())
                add(name, "latest", f"https://github.com/{name}", lambda at, name=name: github(name, "HEAD", at))
        elif match := re.match(r"https://(?:www\.)?npmjs\.com/package/(.+)", url):
            if match[1] not in seen:
                seen.add(match[1])
                add(f"npm {match[1]}", None, url, lambda at, name=match[1]: npm(name, at))
        elif match := re.match(r"https://crates\.io/crates/(.+)", url):
            newest = latest_crate(match[1])
            add(f"crate {match[1]}", newest, url, lambda at, name=match[1], newest=newest: notices.crate(name, newest, at))
        elif "googlesource.com/boringssl" not in url and not re.fullmatch(r"https://github\.com/[^/]+", url):  # a person
            sys.exit(f"Error: cannot read the link {url} in Bun's LICENSE.md; adapt tools/bun-notices.py")

    def collect(job):
        name, version, source, function, at = job
        found = function(at)
        if isinstance(found, tuple):
            version, found = found
        return name, version, source, found

    problems = []
    with ThreadPoolExecutor(8) as pool:
        packages = list(pool.map(collect, jobs))
    text = notices.bundle(f"Bun {version}\n\nThis image contains the Bun runtime. Bun's own statement comes first, then the texts of the "
                          f"projects that it names. Those marked 'latest' are as published on {date.today()}, because Bun\n"
                          f"names no version of them.\n\n{notices.RULE}\nLICENSE.md of Bun {version}\n{notices.RULE}\n\n{listing.strip()}",
                          packages, Path("licenses/reviewed"), problems)
    if problems:
        sys.exit("\n".join(problems))
    output.write_text(text)
    print(f"PASS wrote the texts of {len(packages)} projects in Bun {version} to {output}")


main(sys.argv[1], Path(sys.argv[2]))
