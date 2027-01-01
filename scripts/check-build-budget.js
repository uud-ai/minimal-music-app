import { appendFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const budgets = {
    javascript: { extension: '.js', maxBytes: 180 * 1024 },
    stylesheet: { extension: '.css', maxBytes: 75 * 1024 },
    html: { extension: '.html', maxBytes: 30 * 1024 }
};

function listFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? listFiles(path) : [path];
    });
}

const files = listFiles(root);
const metrics = Object.entries(budgets).map(([name, budget]) => {
    const matchingFiles = files.filter((path) => path.endsWith(budget.extension));
    const bytes = matchingFiles
        .reduce((sum, path) => sum + statSync(path).size, 0);
    return {
        name,
        bytes,
        maxBytes: budget.maxBytes,
        pass: matchingFiles.length > 0 && bytes <= budget.maxBytes
    };
});

console.log('Production asset budgets:');
for (const metric of metrics) {
    console.log(`  ${metric.name}: ${(metric.bytes / 1024).toFixed(1)} / ${(metric.maxBytes / 1024).toFixed(0)} KiB ${metric.pass ? 'PASS' : 'FAIL'}`);
}

if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = metrics.map(({ name, bytes, maxBytes, pass }) =>
        `| ${name} | ${(bytes / 1024).toFixed(1)} KiB | ${(maxBytes / 1024).toFixed(0)} KiB | ${pass ? 'pass' : 'fail'} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
        '### Production asset budgets',
        '',
        '| Asset | Built | Budget | Result |',
        '| --- | ---: | ---: | --- |',
        ...rows,
        ''
    ].join('\n'));
}

if (metrics.some((metric) => !metric.pass)) process.exitCode = 1;
