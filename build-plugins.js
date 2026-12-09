#!/usr/bin/env node
// Zero-config: drop this file anywhere in the repo and run `node build-plugins.js`.
// It finds every *.zip in the repo on its own (skipping node_modules/.git/target/dist),
// treats each as one Maven plugin project, builds it, and copies the resulting
// jar into dist/ next to wherever this script lives. No plugins/ folder, no
// arguments, no setup.
//
// Needs Java 21 + Maven + unzip on PATH (already present on the GitHub Actions
// ubuntu-latest runner). No npm dependencies -- just node's built-ins.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const repoRoot = findRepoRoot(__dirname);
const distDir = path.join(__dirname, 'dist');
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist']);

function findRepoRoot(start) {
    let dir = start;
    while (dir !== path.parse(dir).root) {
        if (fs.existsSync(path.join(dir, '.git'))) return dir;
        dir = path.dirname(dir);
    }
    return start; // not in a git repo (e.g. run standalone) -- just search from here
}

function findZips(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            findZips(full, out);
        } else if (entry.isFile() && entry.name.endsWith('.zip')) {
            out.push(full);
        }
    }
    return out;
}

function run(cmd, args, opts = {}) {
    return execFileSync(cmd, args, { stdio: 'pipe', encoding: 'utf8', ...opts });
}

// Most of these zips have one top-level folder (e.g. AbyssalForge/pom.xml)
// rather than a pom.xml at the zip root, so look one level down too instead
// of assuming either layout.
function findPom(extractedDir) {
    const direct = path.join(extractedDir, 'pom.xml');
    if (fs.existsSync(direct)) return direct;

    const entries = fs.readdirSync(extractedDir, { withFileTypes: true }).filter(e => e.isDirectory());
    for (const entry of entries) {
        const nested = path.join(extractedDir, entry.name, 'pom.xml');
        if (fs.existsSync(nested)) return nested;
    }
    return null;
}

// target/ can hold more than one jar (e.g. a *-sources.jar). Prefer the real
// plugin jar by excluding sources/javadoc jars, then picking the largest if
// more than one candidate remains.
function findBuiltJar(projectDir) {
    const targetDir = path.join(projectDir, 'target');
    if (!fs.existsSync(targetDir)) return null;

    const candidates = fs.readdirSync(targetDir)
        .filter(f => f.endsWith('.jar') && !/sources|javadoc/i.test(f))
        .map(f => path.join(targetDir, f));

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return candidates[0];
}

function buildOne(zipPath) {
    const label = path.basename(zipPath, '.zip');
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-build-'));

    console.log(`\n=== ${path.relative(repoRoot, zipPath)} ===`);
    try {
        run('unzip', ['-q', zipPath, '-d', workDir]);

        const pomPath = findPom(workDir);
        if (!pomPath) {
            throw new Error('no pom.xml found at the zip root or one level down');
        }
        const projectDir = path.dirname(pomPath);
        console.log(`pom.xml: ${path.relative(workDir, pomPath) || 'pom.xml'}`);

        console.log('running mvn -B package ...');
        run('mvn', ['-B', 'package'], { cwd: projectDir });

        const jarPath = findBuiltJar(projectDir);
        if (!jarPath) {
            throw new Error('mvn package succeeded but no jar was found in target/');
        }

        fs.mkdirSync(distDir, { recursive: true });
        const destName = `${label}.jar`;
        const destPath = path.join(distDir, destName);
        fs.copyFileSync(jarPath, destPath);

        const sizeKb = (fs.statSync(destPath).size / 1024).toFixed(0);
        console.log(`✅ built ${destName} (${sizeKb} KB)`);
        return { zip: zipPath, ok: true, jar: destName };
    } catch (err) {
        const output = err.stdout || err.stderr || err.message;
        console.error(`❌ ${label} failed:\n${String(output).slice(-4000)}`);
        return { zip: zipPath, ok: false, error: err.message };
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

function main() {
    const zips = findZips(repoRoot);
    if (zips.length === 0) {
        console.error(`No .zip files found anywhere under ${repoRoot}`);
        process.exit(1);
    }
    console.log(`Found ${zips.length} plugin zip(s) under ${repoRoot}:`);
    for (const z of zips) console.log(`  - ${path.relative(repoRoot, z)}`);

    const results = zips.map(buildOne);

    console.log('\n=== Summary ===');
    for (const r of results) {
        console.log(r.ok ? `✅ ${path.relative(repoRoot, r.zip)} -> dist/${r.jar}` : `❌ ${path.relative(repoRoot, r.zip)}: ${r.error}`);
    }

    if (results.some(r => !r.ok)) {
        process.exit(1);
    }
}

main();
