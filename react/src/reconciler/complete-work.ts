/**
 * completeWork: the way up. Runs when a fiber and all its children are done.
 *
 *   - a new host fiber creates its node and appends its children's nodes to
 *     it, so a new subtree is built bottom-up, entirely off-screen
 *   - an existing host fiber whose props changed is flagged Update; the
 *     node itself is touched only in the commit
 *   - every fiber bubbles up its children's `flags` and `lanes`, so the
 *     commit can skip clean subtrees and the root knows what is left to do
 *
 * This file is a model of ReactFiberCompleteWork.js.
 */
import { popProvider } from './context.ts'
import {
  ContextProvider,
  HostComponent,
  HostText,
  NoFlags,
  Update,
  type Fiber,
  type FiberRoot,
} from './fiber.ts'
import { mergeLanes, NoLanes } from './lanes.ts'

export function completeWork(current: Fiber | null, workInProgress: Fiber, root: FiberRoot): void {
  const host = root.host
  const newProps = workInProgress.pendingProps
  switch (workInProgress.tag) {
    case HostComponent: {
      if (current !== null && workInProgress.stateNode != null) {
        // React 19 compares the props in the commit (commitUpdate); here we
        // only note that they are a different object.
        if (current.memoizedProps !== newProps) workInProgress.flags |= Update
      } else {
        const instance = host.createInstance(workInProgress.type, newProps, root.containerInfo, workInProgress)
        appendAllChildren(instance, workInProgress, root)
        workInProgress.stateNode = instance
        host.finalizeInitialChildren(instance, workInProgress.type, newProps)
      }
      break
    }
    case HostText: {
      if (current !== null && workInProgress.stateNode != null) {
        if (current.memoizedProps !== newProps) workInProgress.flags |= Update
      } else {
        workInProgress.stateNode = host.createTextInstance(newProps, root.containerInfo, workInProgress)
      }
      break
    }
    case ContextProvider:
      popProvider(workInProgress.type)
      break
  }
  bubbleProperties(workInProgress)
}

/**
 * Appends the nearest host nodes below `workInProgress` to `parent`. Not
 * only direct children: a component or fragment has no node of its own,
 * so the walk goes through it to the host nodes it rendered.
 */
function appendAllChildren(parent: unknown, workInProgress: Fiber, root: FiberRoot): void {
  let node = workInProgress.child
  while (node !== null) {
    if (node.tag === HostComponent || node.tag === HostText) {
      root.host.appendInitialChild(parent, node.stateNode)
    } else if (node.child !== null) {
      node.child.return = node
      node = node.child
      continue
    }
    if (node === workInProgress) return
    while (node.sibling === null) {
      if (node.return === null || node.return === workInProgress) return
      node = node.return
    }
    node.sibling.return = node.return
    node = node.sibling
  }
}

function bubbleProperties(completedWork: Fiber): void {
  // A bailed-out subtree was not rendered: its children are the current
  // tree's fibers, still carrying flags from their last commit. Those
  // must not be committed again.
  const didBailout = completedWork.alternate !== null && completedWork.alternate.child === completedWork.child
  let newChildLanes = NoLanes
  let subtreeFlags = NoFlags
  let child = completedWork.child
  while (child !== null) {
    newChildLanes = mergeLanes(newChildLanes, mergeLanes(child.lanes, child.childLanes))
    if (!didBailout) {
      subtreeFlags |= child.subtreeFlags
      subtreeFlags |= child.flags
    }
    child.return = completedWork
    child = child.sibling
  }
  completedWork.subtreeFlags |= subtreeFlags
  completedWork.childLanes = newChildLanes
}
