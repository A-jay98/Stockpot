import { Trash2, Undo2 } from 'lucide-react'
import { useNavigate } from 'react-router'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { Capture } from '../../offline/replica'
import {
  Button,
  type ButtonProps,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
  toast,
} from '../../ui'

/** Undoes a saved receipt and opens it for review again, with the same choices picked. */
export function useUndoReceipt() {
  const navigate = useNavigate()
  return async (id: string) => {
    await dispatch('capture.undo', { id })
    if ((await db.capture.get(id))?.status === 'committed') {
      toast({
        title: 'Nothing to undo',
        description: 'Everything from this receipt was used or changed since.',
        tone: 'error',
      })
      return
    }
    await navigate(`/captures/${id}`)
  }
}

export function UndoReceipt({ id, ...rest }: { id: string } & ButtonProps) {
  const undo = useUndoReceipt()
  return (
    <Button size="sm" variant="secondary" {...rest} onClick={() => void undo(id)}>
      <Undo2 aria-hidden />
      Undo
    </Button>
  )
}

/** On a receipt that was undone: what that did, and what to do next. */
export function UndoneNote({ capture }: { capture: Capture }) {
  const kept = capture.summary.kept?.length
  return (
    <div role="status" className="rounded-lg bg-brand-soft px-3.5 py-3 text-[14px]">
      <b className="block">Receipt undone</b>
      {kept
        ? `${kept} ${kept === 1 ? 'item stays' : 'items stay'} in your Kitchen: used or changed since. `
        : 'Your List and Kitchen are back as they were. '}
      Your choices are still picked, so fix what was wrong and save it again. Its prices count once
      it’s saved.
    </div>
  )
}

export function DeleteReceipt({ id }: { id: string }) {
  const navigate = useNavigate()
  const remove = async () => {
    await navigate('/receipts', { replace: true })
    await dispatch('capture.delete', { id })
  }
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost" className="self-start text-expired">
          <Trash2 aria-hidden />
          Delete this receipt
        </Button>
      </DialogTrigger>
      <DialogContent
        title="Delete this receipt?"
        description="Its prices and photos go too. Your List and Kitchen stay as they are."
      >
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="secondary">Keep</Button>
          </DialogClose>
          <DialogClose asChild>
            <Button variant="danger" onClick={() => void remove()}>
              Delete
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}
