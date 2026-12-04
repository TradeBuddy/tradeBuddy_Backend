import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const assets = ["src/integrations/upstox/MarketDataFeedV3.proto"];

for (const relativePath of assets) {
  const destination = join("dist", relativePath.replace(/^src\//, ""));
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(relativePath, destination);
  console.log(`Copied ${relativePath} -> ${destination}`);
}
