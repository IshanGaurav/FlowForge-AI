import fs from 'node:fs';
import path from 'node:path';

const resultsDir = path.resolve(process.cwd(), 'benchmarks', 'results');
if (fs.existsSync(resultsDir)) {
  fs.rmSync(resultsDir, { recursive: true, force: true });
  console.log('Removed benchmarks/results/');
} else {
  console.log('benchmarks/results/ does not exist; nothing to clean.');
}
