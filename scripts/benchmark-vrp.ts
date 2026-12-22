import * as fs from 'fs';
import * as path from 'path';
import {
  formatBenchmarkCsv,
  runFullVrpBenchmark,
} from '../src/vrp/benchmark/vrp-benchmark.runner';

async function main() {
  console.log('Running SmartExpress VRP Benchmark (4 scenarios x 5 seeds x 4 algorithms)...');
  const { runs, summary, markdownReport } = await runFullVrpBenchmark();

  const outDir = path.resolve(__dirname, '..', 'benchmark-results');
  fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(path.join(outDir, 'vrp-runs.json'), JSON.stringify(runs, null, 2), 'utf8');
  fs.writeFileSync(path.join(outDir, 'vrp-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  fs.writeFileSync(path.join(outDir, 'vrp-summary.csv'), formatBenchmarkCsv(summary), 'utf8');
  fs.writeFileSync(path.join(outDir, 'vrp-report.md'), markdownReport, 'utf8');

  console.log('\n' + markdownReport);
  console.log(`Saved benchmark outputs to: ${outDir}`);
}

main().catch((err) => {
  console.error('VRP benchmark failed:', err);
  process.exit(1);
});
