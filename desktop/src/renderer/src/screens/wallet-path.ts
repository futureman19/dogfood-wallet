export const fileName = (path:string) => path.split(/[\\/]/).pop() || '';
export function folderEnd(path:string) {
  if(path.length<=53)return path;
  const clean=path.replace(/[\\/]+$/,''), leaf=fileName(clean);
  return clean===leaf ? leaf : '…'+clean.slice(-(leaf.length+1));
}