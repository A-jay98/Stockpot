import { useState } from 'react'
import { cn, Dialog, DialogContent, DialogTrigger } from '../../ui'
import { BlobImage } from '../photos/BlobImage'

/** A receipt's photos, top to bottom. Tap one for the full photo; tap that to zoom. */
export function ReceiptPhotos({ refs, className }: { refs: string[]; className?: string }) {
  if (refs.length === 0) return null
  return (
    <ol className="m-0 flex shrink-0 list-none gap-2 p-0" aria-label="Receipt photos">
      {refs.map((ref, i) => (
        <li key={ref}>
          <Dialog>
            <DialogTrigger asChild>
              <button
                type="button"
                aria-label={`Open receipt photo ${i + 1}`}
                className="block border-0 bg-transparent p-0"
              >
                <BlobImage
                  blobRef={ref}
                  w={256}
                  alt=""
                  className={cn(
                    'h-[104px] w-[78px] rounded-md border border-border object-cover',
                    className,
                  )}
                />
              </button>
            </DialogTrigger>
            <DialogContent
              title={refs.length > 1 ? `Receipt photo ${i + 1} of ${refs.length}` : 'Receipt photo'}
              className="max-w-[720px]"
            >
              <FullPhoto blobRef={ref} />
            </DialogContent>
          </Dialog>
        </li>
      ))}
    </ol>
  )
}

function FullPhoto({ blobRef }: { blobRef: string }) {
  const [zoom, setZoom] = useState(false)
  return (
    <div className="max-h-[70dvh] overflow-auto rounded-md">
      <button
        type="button"
        aria-label={zoom ? 'Zoom out' : 'Zoom in'}
        onClick={() => setZoom((z) => !z)}
        className={cn('block border-0 bg-transparent p-0', zoom ? 'w-[250%]' : 'w-full')}
      >
        <BlobImage blobRef={blobRef} alt="Receipt" className="block w-full" />
      </button>
    </div>
  )
}
