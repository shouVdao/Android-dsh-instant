import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { SANDBOX_INVALID_ROOT } from '../src/contract.js'
import { canonicalPath, isInside, validateAuxiliaryRoot, validateWorkspaceRoot } from '../src/workspace.js'

function fixture(): { root: string; dshHome: string; workspaces: string; workspace: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-sandbox-ws-'))
  const dshHome = path.join(root, 'dsh-home')
  const workspaces = path.join(root, 'workspaces')
  const workspace = path.join(workspaces, 'agent-1')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(dshHome, 'auth.json'), '{"token":"secret"}')
  return { root, dshHome, workspaces, workspace }
}

describe('isInside', () => {
  it('is segment-aware, not prefix-aware', () => {
    expect(isInside('/a/bc', '/a/b')).toBe(false)
    expect(isInside('/a/b/c', '/a/b')).toBe(true)
    expect(isInside('/a/b', '/a/b')).toBe(true)
  })

  it('rejects traversal escapes', () => {
    expect(isInside('/a/b/../../etc', '/a/b')).toBe(false)
  })
})

describe('validateWorkspaceRoot', () => {
  it('accepts <appData>/workspaces/<id>', () => {
    const { dshHome, workspaces, workspace } = fixture()
    expect(validateWorkspaceRoot(workspace, { dshHome, workspacesRoot: workspaces }).root).toBe(canonicalPath(workspace))
  })

  it('rejects dsh-home as the workspace root', () => {
    const { dshHome, workspaces } = fixture()
    expect(() => validateWorkspaceRoot(dshHome, { dshHome, workspacesRoot: workspaces })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT, subject: 'workspace root' }),
    )
  })

  it('rejects a subdirectory of dsh-home (credentials) with a credential-specific reason', () => {
    const { dshHome, workspaces } = fixture()
    const inside = path.join(dshHome, 'profiles')
    mkdirSync(inside, { recursive: true })
    try {
      validateWorkspaceRoot(inside, { dshHome, workspacesRoot: workspaces })
      throw new Error('should have rejected')
    } catch (error) {
      expect(error).toMatchObject({ code: SANDBOX_INVALID_ROOT })
      expect((error as Error).message).toContain('credentials')
    }
  })

  it('rejects a workspace outside <appData>/workspaces', () => {
    const { dshHome, workspaces } = fixture()
    expect(() => validateWorkspaceRoot(path.join(dshHome, '..', 'elsewhere'), { dshHome, workspacesRoot: workspaces })).toThrow()
  })

  it('rejects relative paths and the filesystem root', () => {
    const { dshHome, workspaces } = fixture()
    expect(() => validateWorkspaceRoot('workspaces/x', { dshHome, workspacesRoot: workspaces })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT }),
    )
    expect(() => validateWorkspaceRoot(path.parse(process.cwd()).root, { dshHome, workspacesRoot: workspaces })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT }),
    )
  })

  it('rejects a non-existent workspace (fail closed)', () => {
    const { dshHome, workspaces } = fixture()
    expect(() => validateWorkspaceRoot(path.join(workspaces, 'missing'), { dshHome, workspacesRoot: workspaces })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT }),
    )
  })

  it('honours allowOutsideWorkspacesRoot only when explicitly enabled', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dsh-sandbox-ws2-'))
    const dshHome = path.join(root, 'dsh-home')
    const outside = path.join(root, 'picked')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(outside, { recursive: true })
    expect(() =>
      validateWorkspaceRoot(outside, { dshHome, workspacesRoot: path.join(root, 'workspaces') }),
    ).toThrow()
    expect(
      validateWorkspaceRoot(outside, {
        dshHome,
        workspacesRoot: path.join(root, 'workspaces'),
        allowOutsideWorkspacesRoot: true,
      }).root,
    ).toBe(canonicalPath(outside))
  })
})

describe('validateAuxiliaryRoot', () => {
  it('accepts a sibling temp directory', () => {
    const { root, dshHome, workspace } = fixture()
    const temp = path.join(root, 'tmp')
    mkdirSync(temp)
    expect(validateAuxiliaryRoot(temp, { dshHome, workspaceRoot: workspace, subject: 'sandbox temp directory' })).toBe(
      canonicalPath(temp),
    )
  })

  it('rejects a temp directory inside dsh-home', () => {
    const { dshHome, workspace } = fixture()
    const temp = path.join(dshHome, 'tmp')
    mkdirSync(temp, { recursive: true })
    expect(() => validateAuxiliaryRoot(temp, { dshHome, workspaceRoot: workspace })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT }),
    )
  })

  it('rejects roots inside the workspace and ancestors of the workspace', () => {
    const { root, dshHome, workspaces, workspace } = fixture()
    const inside = path.join(workspace, 'sub')
    mkdirSync(inside)
    expect(() => validateAuxiliaryRoot(inside, { dshHome, workspaceRoot: workspace })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT }),
    )
    expect(() => validateAuxiliaryRoot(workspaces, { dshHome, workspaceRoot: workspace })).toThrowError(
      expect.objectContaining({ code: SANDBOX_INVALID_ROOT }),
    )
    const sibling = path.join(root, 'extra')
    mkdirSync(sibling)
    expect(validateAuxiliaryRoot(sibling, { dshHome, workspaceRoot: workspace })).toBe(canonicalPath(sibling))
  })

  it('rejects non-absolute roots', () => {
    const { dshHome } = fixture()
    expect(() => validateAuxiliaryRoot('tmp', { dshHome })).toThrowError(expect.objectContaining({ code: SANDBOX_INVALID_ROOT }))
  })
})
