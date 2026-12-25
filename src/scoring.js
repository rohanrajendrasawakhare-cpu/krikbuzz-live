// Pure cricket-scoring helpers. No I/O here so these are trivially unit-testable.

export const BUCKET_LABELS = ['0-5', '6-10', '11+'];

// Map a runs-in-an-over total to a bucket index.
// 0 => '0-5', 1 => '6-10', 2 => '11+'
export function bucketIndex(runs) {
  if (runs <= 5) return 0;
  if (runs <= 10) return 1;
  return 2;
}

// Validate a bucket coming from the client. Accepts the labels in the contract
// ("0-5", "6-10", "11+") or the numeric index 0/1/2. Returns the index or null.
export function parseBucket(input) {
  if (input === 0 || input === 1 || input === 2) return input;
  const i = BUCKET_LABELS.indexOf(String(input).trim());
  return i === -1 ? null : i;
}

// Prediction points: 10 for the exact bucket, 3 for an adjacent one, else 0.
export function predictionPoints(actualBucket, predictedBucket) {
  if (actualBucket === predictedBucket) return 10;
  if (Math.abs(actualBucket - predictedBucket) === 1) return 3;
  return 0;
}

// Overs display from a count of legal balls: 2 overs + 3 balls => "2.3".
export function oversText(legalBalls) {
  const overs = Math.floor(legalBalls / 6);
  const balls = legalBalls % 6;
  return `${overs}.${balls}`;
}

// Run rate = runs per over. Returns a number rounded to 2 dp (0 when no balls).
export function runRate(runs, legalBalls) {
  if (legalBalls === 0) return 0;
  const overs = legalBalls / 6;
  return Math.round((runs / overs) * 100) / 100;
}
