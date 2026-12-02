import { describe, expect, test } from "bun:test"
import { MsysRoot } from "./msys-root.js"

const base = "C:/tools/msys64"

describe("MsysRoot.under", () => {
  test("maps a path under MSYS2's root onto its install folder", () => {
    expect(MsysRoot.under("/tmp/tmp.abc/x", base)).toBe("C:/tools/msys64/tmp/tmp.abc/x")
    expect(MsysRoot.under("/home/val/.bashrc", base)).toBe("C:/tools/msys64/home/val/.bashrc")
    expect(MsysRoot.under("/usr/bin/bash", base)).toBe("C:/tools/msys64/usr/bin/bash")
    expect(MsysRoot.under("/mnt/data/x", base)).toBe("C:/tools/msys64/mnt/data/x")
    expect(MsysRoot.under("/", base)).toBe("C:/tools/msys64/")
  })

  test("leaves the drive paths FSUtil.windowsPath maps", () => {
    for (const drive of ["/c", "/c/", "/c/Users/val", "/C:/Users", "/C:\\Users", "/cygdrive/d/x", "/mnt/c/x", "/mnt/c"])
      expect(MsysRoot.under(drive, base)).toBe(drive)
  })

  test("leaves Windows, UNC and relative paths", () => {
    for (const other of ["C:/Users/val", "C:\\Users\\val", "//server/share/x", "\\\\server\\share", "src/x.ts", "~/x"])
      expect(MsysRoot.under(other, base)).toBe(other)
  })

  test("leaves every path without an MSYS2 root", () => {
    expect(MsysRoot.under("/tmp/x", undefined)).toBe("/tmp/x")
  })
})

describe("MsysRoot.map", () => {
  test("maps onto the install folder cygpath names under MSYS2, and changes nothing elsewhere", () => {
    const root = MsysRoot.root()
    if (process.platform !== "win32" || !process.env.MSYSTEM) {
      expect(root).toBeUndefined()
      expect(MsysRoot.map("/tmp/x")).toBe("/tmp/x")
      return
    }
    expect(root).toMatch(/^[A-Za-z]:\//)
    expect(MsysRoot.map("/tmp/x")).toBe(`${root}/tmp/x`)
    expect(MsysRoot.map("/c/Users")).toBe("/c/Users")
  })
})
