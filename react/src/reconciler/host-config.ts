/**
 * The host config: everything the reconciler needs from a platform.
 *
 * The reconciler decides *what* changes. A renderer says *how*: create a
 * node, append it, remove it, update its props. react-dom implements these
 * with the DOM, React Native with native views, the test renderer with
 * plain objects. The reconciler never touches a host node in any other way.
 *
 *   render phase (pure, interruptible)     commit phase (one go, mutates the host)
 *     createInstance, createTextInstance     appendChild, insertBefore, removeChild
 *     appendInitialChild                     commitUpdate, commitTextUpdate
 *     finalizeInitialChildren                resetAfterCommit
 *
 * The render phase may build nodes, but only nodes nobody can see yet: a
 * new subtree is assembled off-screen and attached in the commit.
 *
 * In the original the parent of a root's children is a separate "container"
 * type with its own methods (appendChildToContainer, ...). Here the
 * container is just another parent.
 */
import type { Fiber } from './fiber.ts'

export interface HostConfig<Instance = any, TextInstance = any, Container = any> {
  createInstance(type: string, props: Record<string, any>, root: Container, fiber: Fiber): Instance
  createTextInstance(text: string, root: Container, fiber: Fiber): TextInstance
  /** Builds the off-screen subtree during the render phase. */
  appendInitialChild(parent: Instance, child: Instance | TextInstance): void
  /** Sets the initial props of a new node. */
  finalizeInitialChildren(instance: Instance, type: string, props: Record<string, any>): void

  appendChild(parent: Instance | Container, child: Instance | TextInstance): void
  insertBefore(parent: Instance | Container, child: Instance | TextInstance, before: Instance | TextInstance): void
  removeChild(parent: Instance | Container, child: Instance | TextInstance): void
  commitUpdate(instance: Instance, type: string, oldProps: Record<string, any>, newProps: Record<string, any>, fiber: Fiber): void
  commitTextUpdate(textInstance: TextInstance, oldText: string, newText: string): void

  /** What a ref to a host component points at (the DOM node itself in react-dom). */
  getPublicInstance(instance: Instance): unknown
  /** Around every commit, e.g. to save and restore the focused element. */
  prepareForCommit?(container: Container): void
  resetAfterCommit?(container: Container): void
}
