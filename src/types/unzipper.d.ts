// Minimal typings for the part of `unzipper` khipuchat uses (the package ships none).
declare module 'unzipper' {
  export interface ZipEntry {
    path: string
    type: 'File' | 'Directory'
    uncompressedSize: number
    /** From the zip directory, unsigned. `buffer()` does not check it. */
    crc32: number
    buffer(password?: string): Promise<Buffer>
  }
  export interface CentralDirectory {
    files: ZipEntry[]
  }
  export const Open: {
    file(path: string): Promise<CentralDirectory>
  }
}
