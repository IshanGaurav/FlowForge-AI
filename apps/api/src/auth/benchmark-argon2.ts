import { Algorithm, hash, verify } from '@node-rs/argon2';

async function main(): Promise<void> {
  const memoryCost = Number(process.env.ARGON2_MEMORY_KIB ?? 19456);
  const timeCost = Number(process.env.ARGON2_TIME_COST ?? 2);
  const parallelism = Number(process.env.ARGON2_PARALLELISM ?? 1);
  const iterations = 5;
  const samplePassword = 'benchmark-sample-password-123456';

  const hashTimes: number[] = [];
  let lastHash = '';

  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    lastHash = await hash(samplePassword, {
      algorithm: Algorithm.Argon2id,
      memoryCost,
      timeCost,
      parallelism,
    });
    hashTimes.push(Math.round((performance.now() - start) * 100) / 100);
  }

  const verifyTimes: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    const ok = await verify(lastHash, samplePassword);
    if (!ok) {
      throw new Error('Argon2id verify failed during benchmark');
    }
    verifyTimes.push(Math.round((performance.now() - start) * 100) / 100);
  }

  const avg = (values: number[]) =>
    Math.round((values.reduce((acc, v) => acc + v, 0) / values.length) * 100) / 100;

  console.info(
    JSON.stringify({
      event: 'argon2id_benchmark',
      algorithm: 'argon2id',
      memoryCostKiB: memoryCost,
      timeCost,
      parallelism,
      iterations,
      hashMs: hashTimes,
      avgHashMs: avg(hashTimes),
      verifyMs: verifyTimes,
      avgVerifyMs: avg(verifyTimes),
      phcPrefix: lastHash.slice(0, 32),
    }),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Benchmark failed');
  process.exit(1);
});
