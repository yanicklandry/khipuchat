// Minimal typings for the part of `unzipper` khipuchat uses (the package ships none).
declare module 'unzipper' {
  export interface ZipEntry {
    path: string
    type: 'File' | 'Directory'
    uncompressedSize: number
    buffer(password?: string): Promise<Buffer>
  }
  export interface CentralDirectory {
    files: ZipEntry[]
  }
  export const Open: {
    file(path: string): Promise<CentralDirectory>
  }
}
