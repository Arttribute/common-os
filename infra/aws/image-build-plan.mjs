import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const inputs = {
  runner: [
    '.dockerignore', 'apps/runner/Dockerfile', 'apps/runner/Dockerfile.dockerignore',
    'apps/runner/package.json', 'apps/runner/tsconfig.json', 'apps/runner/src',
  ],
  agent: [
    '.dockerignore', '.npmrc', '.pnpmfile.cjs', 'package.json', 'pnpm-lock.yaml',
    'pnpm-workspace.yaml', 'patches', 'tsconfig.json', 'turbo.json', 'apps/api/agent',
    'packages/daemon', 'packages/event-schema', 'packages/sdk',
  ],
};

// CodeBuild receives a git archive. Fingerprint its source before any compiler
// or dependency installation writes files into the build context.
export function imageFingerprint(root, target) {
  const digest = createHash('sha256');
  digest.update(JSON.stringify(['v1', 'linux/amd64', target]));
  function add(path) {
    const fullPath = join(root, path);
    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      digest.update(JSON.stringify([path, 'missing']));
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(fullPath).sort()) add(`${path}/${entry}`);
      return;
    }
    const content = stat.isSymbolicLink() ? readlinkSync(fullPath) : readFileSync(fullPath);
    digest.update(JSON.stringify([path, stat.mode & 0o111, stat.isSymbolicLink(), Buffer.byteLength(content)]));
    digest.update(content);
  }
  for (const path of ['buildspec.aws.yml', ...inputs[target]]) add(path);
  return digest.digest('hex');
}

export function planImage({ repository, fingerprint, deployed, buildNumber, force }) {
  const prefix = `${repository}:src-${fingerprint}-`;
  if (!force && deployed?.startsWith(prefix) && /^\d+$/.test(deployed.slice(prefix.length))) {
    return { uri: deployed, build: false };
  }
  return { uri: `${prefix}${buildNumber}`, build: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deployed = new Map(JSON.parse(readFileSync(0, 'utf8')).map(
    ({ ParameterKey, ParameterValue }) => [ParameterKey, ParameterValue],
  ));
  const registry = `${process.env.AWS_ACCOUNT_ID}.dkr.ecr.${process.env.AWS_REGION}.amazonaws.com`;
  const result = {};
  for (const target of Object.keys(inputs)) {
    const type = target[0].toUpperCase() + target.slice(1);
    result[target] = planImage({
      repository: `${registry}/${process.env[`${target.toUpperCase()}_ECR_REPOSITORY`]}`,
      fingerprint: imageFingerprint(process.cwd(), target),
      deployed: deployed.get(`${type}ImageUri`),
      buildNumber: process.env.CODEBUILD_BUILD_NUMBER,
      force: process.env.COMMON_OS_FORCE_IMAGE_REBUILD === 'true',
    });
  }
  console.log(JSON.stringify(result));
}
