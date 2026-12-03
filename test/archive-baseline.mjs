const protocolMoves = new Map([
  ['lib/tools.js', 'protocol/tools.js'],
  ['lib/profile.js', 'protocol/profile.js'],
  ['lib/tool-platform.js', 'protocol/capabilities.js'],
]);

export function withProtocolArchivePaths(files) {
  return files
    .map((file) => {
      const prefix = /^apps\/(?:chrome|firefox)-extension\//.exec(file)?.[0] ?? '';
      const moved = protocolMoves.get(file.slice(prefix.length));
      return moved ? prefix + moved : file;
    })
    .sort();
}
