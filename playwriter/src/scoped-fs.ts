import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

/**
 * A sandboxed fs wrapper that restricts all file operations to allowed directories.
 * Any attempt to access files outside the allowed directories will throw an EPERM error.
 *
 * By default, allows access to:
 * - The base directory captured when the sandbox is created
 * - /tmp
 * - os.tmpdir()
 *
 * This is used in the MCP VM context to prevent agents from accessing sensitive system files.
 */
export class ScopedFS {
  private allowedDirs: string[]
  private allowedRealDirs: string[]
  private baseDir: string
  private caseInsensitive: boolean

  constructor(allowedDirs?: string[], baseDir?: string, options?: { caseInsensitive?: boolean }) {
    this.baseDir = path.resolve(baseDir || process.cwd())
    this.caseInsensitive = options?.caseInsensitive ?? process.platform === 'win32'

    // Default allowed directories: session cwd, /tmp (POSIX only), os.tmpdir()
    const defaultDirs = process.platform === 'win32' ? [this.baseDir, os.tmpdir()] : [this.baseDir, '/tmp', os.tmpdir()]

    // Use provided dirs or defaults, resolve all to absolute paths
    const dirs = allowedDirs ?? defaultDirs
    this.allowedDirs = [...new Set(dirs.map((d) => path.resolve(d)))]
    this.allowedRealDirs = [
      ...new Set(
        this.allowedDirs.map((d) => {
          try {
            return fs.realpathSync(d)
          } catch {
            return d
          }
        }),
      ),
    ]
  }

  private normalizeForCompare(p: string): string {
    if (!this.caseInsensitive) return p
    const slashed = p.replace(/[\\/]+/g, '/')
    const trimmed = slashed.length > 1 && !/^[a-zA-Z]:\/$/.test(slashed) ? slashed.replace(/\/+$/, '') : slashed
    return trimmed.toLowerCase()
  }

  /**
   * Check if a resolved path is within any of the allowed directories.
   */
  private isPathAllowed(resolved: string): boolean {
    const sep = this.caseInsensitive ? '/' : path.sep
    const normResolved = this.normalizeForCompare(resolved)
    const matches = (dir: string) => {
      const normDir = this.normalizeForCompare(dir)
      const prefix = normDir.endsWith(sep) ? normDir : normDir + sep
      return normResolved === normDir || normResolved.startsWith(prefix)
    }
    return this.allowedDirs.some(matches) || this.allowedRealDirs.some(matches)
  }

  private static readonly MAX_SYMLINK_HOPS = 40

  private createEpermError(message: string, filePath?: string): NodeJS.ErrnoException {
    const error = new Error(message) as NodeJS.ErrnoException
    error.code = 'EPERM'
    error.errno = -1
    error.syscall = 'access'
    if (filePath !== undefined) {
      error.path = filePath
    }
    return error
  }

  private normalizePathLike(value: fs.PathLike): string {
    if (value instanceof URL) {
      return fileURLToPath(value)
    }
    return String(value)
  }

  private parsePathRootAndSegments(filePath: string): { root: string; segments: string[] } {
    const parsedRoot = path.parse(filePath).root
    const sepRegex = process.platform === 'win32' ? /[\\/]+/ : /\/+/
    if (parsedRoot) {
      const rest = filePath.slice(parsedRoot.length)
      return {
        root: parsedRoot,
        segments: rest.split(sepRegex).filter((s) => s.length > 0),
      }
    }
    return {
      root: '',
      segments: filePath.split(sepRegex).filter((s) => s.length > 0),
    }
  }

  private mapPathForStat(candidate: string, remap?: { destRoot: string; srcRoot: string }): string {
    if (!remap) return candidate
    const sep = this.caseInsensitive ? '/' : path.sep
    const normCandidate = this.normalizeForCompare(candidate)
    const normDest = this.normalizeForCompare(remap.destRoot)
    if (normCandidate === normDest) {
      return remap.srcRoot
    }
    const destPrefix = normDest.endsWith(sep) ? normDest : normDest + sep
    if (normCandidate.startsWith(destPrefix)) {
      const rel = candidate.slice(remap.destRoot.length).replace(/^[\\/]+/, '')
      return path.join(remap.srcRoot, rel)
    }
    return candidate
  }

  /**
   * Resolve a path component-by-component following POSIX symlink semantics
   * (without lexically collapsing `..` before symlink resolution).
   * Handles dangling symlinks, trailing non-existent segments, symlink loops/chains,
   * and optional post-rename virtual path remapping.
   */
  private resolveComponentByComponent(
    inputPath: string,
    startDir: string,
    remap?: { destRoot: string; srcRoot: string },
  ): string {
    const inputParsed = this.parsePathRootAndSegments(inputPath)
    let currentRoot: string
    const currentParts: string[] = []
    let remaining: string[]

    if (inputParsed.root) {
      currentRoot = inputParsed.root
      remaining = [...inputParsed.segments].reverse()
    } else {
      const startParsed = this.parsePathRootAndSegments(path.resolve(startDir))
      currentRoot = startParsed.root
      remaining = [...startParsed.segments, ...inputParsed.segments].reverse()
    }

    let hops = 0
    while (remaining.length > 0) {
      const segment = remaining.pop()!
      if (segment === '' || segment === '.') {
        continue
      }
      if (segment === '..') {
        if (currentParts.length > 0) {
          currentParts.pop()
        }
        continue
      }

      const candidate =
        currentParts.length > 0
          ? path.join(currentRoot, ...currentParts, segment)
          : path.join(currentRoot, segment)
      const statPath = this.mapPathForStat(candidate, remap)

      let lstat: fs.Stats | null = null
      try {
        lstat = fs.lstatSync(statPath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          currentParts.push(segment)
          continue
        }
        throw this.createEpermError(
          `EPERM: operation not permitted, cannot resolve real path (${code ?? 'UNKNOWN'}): ${inputPath}`,
          inputPath,
        )
      }

      if (lstat.isSymbolicLink()) {
        hops += 1
        if (hops > ScopedFS.MAX_SYMLINK_HOPS) {
          throw this.createEpermError(
            `EPERM: operation not permitted, too many symbolic links while resolving: ${inputPath}`,
            inputPath,
          )
        }
        let linkTarget: string
        try {
          linkTarget = fs.readlinkSync(statPath)
        } catch (linkError) {
          const linkCode = (linkError as NodeJS.ErrnoException).code
          throw this.createEpermError(
            `EPERM: operation not permitted, cannot resolve symlink (${linkCode ?? 'UNKNOWN'}): ${inputPath}`,
            inputPath,
          )
        }
        const targetParsed = this.parsePathRootAndSegments(linkTarget)
        if (targetParsed.root) {
          currentRoot = targetParsed.root
          currentParts.length = 0
        }
        for (let i = targetParsed.segments.length - 1; i >= 0; i -= 1) {
          remaining.push(targetParsed.segments[i])
        }
        continue
      }

      currentParts.push(segment)
    }

    return currentParts.length > 0 ? path.join(currentRoot, ...currentParts) : currentRoot
  }

  /**
   * Resolve symlinks on the target or its nearest existing ancestor so symlinks
   * (including dangling symlinks and targets with `..`) inside an allowed directory
   * cannot escape the sandbox.
   */
  private resolveRealPath(filePath: string): string {
    return this.resolveComponentByComponent(filePath, this.baseDir)
  }

  private validateSymlinkTarget(
    targetStr: string,
    linkDir: string,
    remap?: { destRoot: string; srcRoot: string },
  ): void {
    const realLinkDir = this.resolveComponentByComponent(linkDir, this.baseDir, remap)
    const realTarget = this.resolveComponentByComponent(targetStr, realLinkDir, remap)
    if (!this.isPathAllowed(realTarget)) {
      throw this.createEpermError(
        `EPERM: operation not permitted, symlink target outside allowed directories`,
        targetStr,
      )
    }
  }

  private validateSymlink(target: fs.PathLike, linkPath: fs.PathLike): { targetStr: string; resolvedLink: string } {
    const resolvedLink = this.resolvePath(this.normalizePathLike(linkPath))
    const targetStr = this.normalizePathLike(target)
    // Target is resolved component-by-component relative to the real directory containing the link
    const linkDir = this.resolveRealPath(path.dirname(resolvedLink))
    this.validateSymlinkTarget(targetStr, linkDir)
    return { targetStr, resolvedLink }
  }

  private readlinkOrFailClosed(filePath: string): string {
    try {
      return fs.readlinkSync(filePath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw this.createEpermError(
        `EPERM: operation not permitted, cannot read symlink (${code ?? 'UNKNOWN'}): ${filePath}`,
        filePath,
      )
    }
  }

  private validateDirectorySymlinksForMove(
    srcDir: string,
    destDir: string,
    remap: { destRoot: string; srcRoot: string },
  ): void {
    let entries: string[]
    try {
      entries = fs.readdirSync(srcDir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        return
      }
      throw this.createEpermError(
        `EPERM: operation not permitted, cannot inspect directory for rename (${code ?? 'UNKNOWN'}): ${srcDir}`,
        srcDir,
      )
    }

    for (const entry of entries) {
      const childSrc = path.join(srcDir, entry)
      const childDest = path.join(destDir, entry)
      let childStat: fs.Stats
      try {
        childStat = fs.lstatSync(childSrc)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') {
          continue
        }
        throw this.createEpermError(
          `EPERM: operation not permitted, cannot inspect entry for rename (${code ?? 'UNKNOWN'}): ${childSrc}`,
          childSrc,
        )
      }

      if (childStat.isSymbolicLink()) {
        const linkTarget = this.readlinkOrFailClosed(childSrc)
        this.validateSymlinkTarget(linkTarget, destDir, remap)
      } else if (childStat.isDirectory()) {
        this.validateDirectorySymlinksForMove(childSrc, childDest, remap)
      }
    }
  }

  private validateRename(resolvedOld: string, resolvedNew: string): void {
    const realOldParent = this.resolveRealPath(path.dirname(resolvedOld))
    const realOld = path.join(realOldParent, path.basename(resolvedOld))

    let stat: fs.Stats
    try {
      stat = fs.lstatSync(realOld)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        // Let fs.rename report ENOENT naturally
        return
      }
      throw this.createEpermError(
        `EPERM: operation not permitted, cannot inspect rename source (${code ?? 'UNKNOWN'}): ${resolvedOld}`,
        resolvedOld,
      )
    }

    const realNewParent = this.resolveRealPath(path.dirname(resolvedNew))
    const effectiveNewPath = path.join(realNewParent, path.basename(resolvedNew))
    const remap = { destRoot: effectiveNewPath, srcRoot: realOld }

    if (stat.isSymbolicLink()) {
      const linkTarget = this.readlinkOrFailClosed(realOld)
      this.validateSymlinkTarget(linkTarget, realNewParent, remap)
      return
    }

    if (stat.isDirectory()) {
      this.validateDirectorySymlinksForMove(realOld, effectiveNewPath, remap)
    }
  }

  /**
   * Resolve a path and ensure it stays within allowed directories.
   * Throws EPERM if the resolved path escapes the sandbox.
   */
  private resolvePath(filePath: string): string {
    // If it's an absolute path, use it directly
    // If it's relative, resolve from the session cwd captured when the sandbox was created.
    const resolved = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(this.baseDir, filePath)
    const realResolved = this.resolveRealPath(filePath)

    if (!this.isPathAllowed(resolved) || !this.isPathAllowed(realResolved)) {
      const error = new Error(
        `EPERM: operation not permitted, access outside allowed directories: ${filePath} (allowed: ${this.allowedDirs.join(', ')})`,
      ) as NodeJS.ErrnoException
      error.code = 'EPERM'
      error.errno = -1
      error.syscall = 'access'
      error.path = filePath
      throw error
    }
    return resolved
  }

  /**
   * Validate that a path stays within allowed directories and return its resolved path.
   * Throws EPERM if the resolved path or its symlink target escapes the sandbox.
   */
  assertPathAllowed(filePath: string): string {
    return this.resolvePath(filePath)
  }

  // Sync methods

  readFileSync = (filePath: fs.PathOrFileDescriptor, options?: any): any => {
    const resolved = this.resolvePath(filePath.toString())
    return fs.readFileSync(resolved, options)
  }

  writeFileSync = (filePath: fs.PathOrFileDescriptor, data: any, options?: any): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.writeFileSync(resolved, data, options)
  }

  appendFileSync = (filePath: fs.PathOrFileDescriptor, data: any, options?: any): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.appendFileSync(resolved, data, options)
  }

  readdirSync = (dirPath: fs.PathLike, options?: any): any => {
    const resolved = this.resolvePath(dirPath.toString())
    return fs.readdirSync(resolved, options)
  }

  mkdirSync = (dirPath: fs.PathLike, options?: any): any => {
    const resolved = this.resolvePath(dirPath.toString())
    return fs.mkdirSync(resolved, options)
  }

  rmdirSync = (dirPath: fs.PathLike, options?: any): void => {
    const resolved = this.resolvePath(dirPath.toString())
    fs.rmdirSync(resolved, options)
  }

  unlinkSync = (filePath: fs.PathLike): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.unlinkSync(resolved)
  }

  statSync = (filePath: fs.PathLike, options?: any): any => {
    const resolved = this.resolvePath(filePath.toString())
    return fs.statSync(resolved, options)
  }

  lstatSync = (filePath: fs.PathLike, options?: any): any => {
    const resolved = this.resolvePath(filePath.toString())
    return fs.lstatSync(resolved, options)
  }

  existsSync = (filePath: fs.PathLike): boolean => {
    try {
      const resolved = this.resolvePath(filePath.toString())
      return fs.existsSync(resolved)
    } catch {
      return false
    }
  }

  accessSync = (filePath: fs.PathLike, mode?: number): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.accessSync(resolved, mode)
  }

  copyFileSync = (src: fs.PathLike, dest: fs.PathLike, mode?: number): void => {
    const resolvedSrc = this.resolvePath(src.toString())
    const resolvedDest = this.resolvePath(dest.toString())
    fs.copyFileSync(resolvedSrc, resolvedDest, mode)
  }

  renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
    const resolvedOld = this.resolvePath(this.normalizePathLike(oldPath))
    const resolvedNew = this.resolvePath(this.normalizePathLike(newPath))
    this.validateRename(resolvedOld, resolvedNew)
    fs.renameSync(resolvedOld, resolvedNew)
  }

  chmodSync = (filePath: fs.PathLike, mode: fs.Mode): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.chmodSync(resolved, mode)
  }

  chownSync = (filePath: fs.PathLike, uid: number, gid: number): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.chownSync(resolved, uid, gid)
  }

  utimesSync = (filePath: fs.PathLike, atime: fs.TimeLike, mtime: fs.TimeLike): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.utimesSync(resolved, atime, mtime)
  }

  realpathSync = (filePath: fs.PathLike, options?: any): any => {
    const resolved = this.resolvePath(filePath.toString())
    const real = fs.realpathSync(resolved, options)
    // Verify the real path is also within allowed directories (handles symlinks)
    const realStr = real.toString()
    if (!this.isPathAllowed(realStr)) {
      const error = new Error(
        `EPERM: operation not permitted, realpath escapes allowed directories`,
      ) as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    }
    return real
  }

  readlinkSync = (filePath: fs.PathLike, options?: any): any => {
    const resolved = this.resolvePath(filePath.toString())
    return fs.readlinkSync(resolved, options)
  }

  symlinkSync = (target: fs.PathLike, linkPath: fs.PathLike, type?: fs.symlink.Type | null): void => {
    const { targetStr, resolvedLink } = this.validateSymlink(target, linkPath)
    fs.symlinkSync(targetStr, resolvedLink, type)
  }

  rmSync = (filePath: fs.PathLike, options?: fs.RmOptions): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.rmSync(resolved, options)
  }

  // Async callback methods

  readFile = (filePath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.readFile as any)(resolved, ...args)
  }

  writeFile = (filePath: any, data: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.writeFile as any)(resolved, data, ...args)
  }

  appendFile = (filePath: any, data: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.appendFile as any)(resolved, data, ...args)
  }

  readdir = (dirPath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(dirPath.toString())
    ;(fs.readdir as any)(resolved, ...args)
  }

  mkdir = (dirPath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(dirPath.toString())
    ;(fs.mkdir as any)(resolved, ...args)
  }

  rmdir = (dirPath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(dirPath.toString())
    ;(fs.rmdir as any)(resolved, ...args)
  }

  unlink = (filePath: any, callback: any): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.unlink(resolved, callback)
  }

  stat = (filePath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.stat as any)(resolved, ...args)
  }

  lstat = (filePath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.lstat as any)(resolved, ...args)
  }

  access = (filePath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.access as any)(resolved, ...args)
  }

  copyFile = (src: any, dest: any, ...args: any[]): void => {
    const resolvedSrc = this.resolvePath(src.toString())
    const resolvedDest = this.resolvePath(dest.toString())
    ;(fs.copyFile as any)(resolvedSrc, resolvedDest, ...args)
  }

  rename = (oldPath: any, newPath: any, callback: any): void => {
    const resolvedOld = this.resolvePath(this.normalizePathLike(oldPath))
    const resolvedNew = this.resolvePath(this.normalizePathLike(newPath))
    this.validateRename(resolvedOld, resolvedNew)
    fs.rename(resolvedOld, resolvedNew, callback)
  }

  chmod = (filePath: any, mode: any, callback: any): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.chmod(resolved, mode, callback)
  }

  chown = (filePath: any, uid: any, gid: any, callback: any): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.chown(resolved, uid, gid, callback)
  }

  rm = (filePath: any, ...args: any[]): void => {
    const resolved = this.resolvePath(filePath.toString())
    ;(fs.rm as any)(resolved, ...args)
  }

  exists = (filePath: any, callback: any): void => {
    try {
      const resolved = this.resolvePath(filePath.toString())
      fs.exists(resolved, callback)
    } catch {
      callback(false)
    }
  }

  // Stream methods

  private sanitizeStreamOptions(methodName: string, resolved: string, options?: any): any {
    if (options && typeof options === 'object') {
      const hasFd = 'fd' in options
      const copy = { ...options }
      if (hasFd || copy.fd !== undefined) {
        throw this.createEpermError(
          `EPERM: operation not permitted, ${methodName} does not allow the fd option`,
          resolved,
        )
      }
      return copy
    }
    return options
  }

  createReadStream = (filePath: fs.PathLike, options?: any): fs.ReadStream => {
    const resolved = this.resolvePath(this.normalizePathLike(filePath))
    const safeOptions = this.sanitizeStreamOptions('createReadStream', resolved, options)
    return fs.createReadStream(resolved, safeOptions)
  }

  createWriteStream = (filePath: fs.PathLike, options?: any): fs.WriteStream => {
    const resolved = this.resolvePath(this.normalizePathLike(filePath))
    const safeOptions = this.sanitizeStreamOptions('createWriteStream', resolved, options)
    return fs.createWriteStream(resolved, safeOptions)
  }

  // Watch methods

  watch = (filePath: any, ...args: any[]): fs.FSWatcher => {
    const resolved = this.resolvePath(filePath.toString())
    return (fs.watch as any)(resolved, ...args)
  }

  watchFile = (filePath: any, ...args: any[]): fs.StatWatcher => {
    const resolved = this.resolvePath(filePath.toString())
    return (fs.watchFile as any)(resolved, ...args)
  }

  unwatchFile = (filePath: any, listener?: any): void => {
    const resolved = this.resolvePath(filePath.toString())
    fs.unwatchFile(resolved, listener)
  }

  // Promise-based API (fs.promises equivalent)
  get promises() {
    const self = this
    return {
      readFile: async (filePath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.readFile(resolved, options)
      },
      writeFile: async (filePath: fs.PathLike, data: any, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.writeFile(resolved, data, options)
      },
      appendFile: async (filePath: fs.PathLike, data: any, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.appendFile(resolved, data, options)
      },
      readdir: async (dirPath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(dirPath.toString())
        return fs.promises.readdir(resolved, options)
      },
      mkdir: async (dirPath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(dirPath.toString())
        return fs.promises.mkdir(resolved, options)
      },
      rmdir: async (dirPath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(dirPath.toString())
        return fs.promises.rmdir(resolved, options)
      },
      unlink: async (filePath: fs.PathLike) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.unlink(resolved)
      },
      stat: async (filePath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.stat(resolved, options)
      },
      lstat: async (filePath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.lstat(resolved, options)
      },
      access: async (filePath: fs.PathLike, mode?: number) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.access(resolved, mode)
      },
      copyFile: async (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
        const resolved = self.resolvePath(src.toString())
        const resolvedDest = self.resolvePath(dest.toString())
        return fs.promises.copyFile(resolved, resolvedDest, mode)
      },
      rename: async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        const resolvedOld = self.resolvePath(self.normalizePathLike(oldPath))
        const resolvedNew = self.resolvePath(self.normalizePathLike(newPath))
        self.validateRename(resolvedOld, resolvedNew)
        return fs.promises.rename(resolvedOld, resolvedNew)
      },
      chmod: async (filePath: fs.PathLike, mode: fs.Mode) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.chmod(resolved, mode)
      },
      chown: async (filePath: fs.PathLike, uid: number, gid: number) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.chown(resolved, uid, gid)
      },
      rm: async (filePath: fs.PathLike, options?: fs.RmOptions) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.rm(resolved, options)
      },
      realpath: async (filePath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        const real = await fs.promises.realpath(resolved, options)
        const realStr = real.toString()
        if (!self.isPathAllowed(realStr)) {
          const error = new Error(
            `EPERM: operation not permitted, realpath escapes allowed directories`,
          ) as NodeJS.ErrnoException
          error.code = 'EPERM'
          throw error
        }
        return real
      },
      readlink: async (filePath: fs.PathLike, options?: any) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.readlink(resolved, options)
      },
      symlink: async (target: fs.PathLike, linkPath: fs.PathLike, type?: string) => {
        const { targetStr, resolvedLink } = self.validateSymlink(target, linkPath)
        return fs.promises.symlink(targetStr, resolvedLink, type as any)
      },
      utimes: async (filePath: fs.PathLike, atime: fs.TimeLike, mtime: fs.TimeLike) => {
        const resolved = self.resolvePath(filePath.toString())
        return fs.promises.utimes(resolved, atime, mtime)
      },
    }
  }

  // Constants passthrough
  constants = fs.constants
}

/**
 * Create a scoped fs instance with allowed directories.
 * Defaults to the captured base directory, /tmp, and os.tmpdir() if no directories specified.
 */
export function createScopedFS(
  allowedDirs?: string[],
  baseDir?: string,
  options?: { caseInsensitive?: boolean },
): ScopedFS {
  return new ScopedFS(allowedDirs, baseDir, options)
}
