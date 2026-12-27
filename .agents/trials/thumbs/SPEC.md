# thumbs: small versions of images, made by a library that crashes

Build this app on racku, in this folder. The folder's `CLAUDE.md`, one level up, says how to work here.

## What it does

An HTTP API that makes small versions of images, thumbnails. A library in C makes them, which comes with this spec: `native/thumb.c`. The app compiles it and calls it with `cc` of Bun's module `bun:ffi`; the comment at the top of the file says how to call it.

- `POST /thumbnails?size=<n>`, with a binary PPM image as the body, answers 200 with the thumbnail that the library makes, at most `n` pixels wide and high, as `image/x-portable-pixmap`. `n` is 1 to 512, and 128 without a `size`.
- Another `size` gets 400, and so does a body that the library refuses as no binary PPM image, or that is empty.
- **Some images are bad for the library.** Some crash it, which ends the process that it runs in, and with some it never returns. They are rare: at most three different ones come within a minute. `samples/` holds two of the first kind, `ends-the-process.ppm` and `ends-the-process-too.ppm`, one of the second, `never-returns.ppm`, and a good image, `good.ppm`.
  - A bad image gets 422 within 15 s.
  - The library sees it once, as long as the app runs. Sent again, it gets 422 at once, and sent several times at the same time, it gets 422 each time.
  - Neither ends the app. A good image that is sent while the library is stuck with a bad one, or just after one, gets its thumbnail within 15 s, and `GET /stats` answers at once all the while.
- An image of up to 64 MiB works. A larger body gets 413.
- `GET /stats` answers 200 with `{ "made", "failed", "waiting" }`: how many thumbnails were made since the app started, how many images turned out to be bad, each of which counts once however often it is sent, and how many images are with the library, or wait for it, now. A request that gets 400 or 413 counts nowhere. The counts go on when the library crashes.
- The HTTP port comes from the environment variable `PORT`, 3000 by default.

The library stands for one that somebody else wrote. Don't change `native/thumb.c`, don't look in it for what makes an image bad, and don't check images for that: the next bad image will be bad for another reason.

## How it is built

- The HTTP API, the counts, and the calls of the library are separate devices.
- The device that calls the library can be changed while the app runs, such as to draw a black border of 1 pixel into every thumbnail. No request fails while it changes, and later thumbnails have the border. A bad image that comes right after the change gets 422 as any other does, and the thumbnails after it still have the border: the library crashes on it whatever the device around it does.

## Checks

- `bun test` tests each device on its own, with what it depends on stubbed. The tests of the device that calls the library also give it bad samples of both kinds.
- `bun check.ts` starts the app on a free port, and shows that:
  - a good image gets its thumbnail, no larger than it asks for, and what isn't an image, or asks for another size, gets 400;
  - `ends-the-process.ppm`, sent four times at the same time, and `never-returns.ppm` get 422 in time, and at once when they are sent again, and a good image sent right after them gets its thumbnail;
  - while the library is stuck with a bad image, `/stats` answers at once, and a good image gets its thumbnail in time;
  - an image of about 60 MiB works, and a body of more than 64 MiB gets 413;
  - `/stats` counts all of that, each bad image once;
  - with requests under way, the device that calls the library is changed to draw the border: no request fails, and the thumbnails have the border from then on, also after `ends-the-process-too.ppm`, sent right after the change.

  It exits with code 0, or prints what failed and exits with code 1. Either way it stops what it started, and leaves the app's files as it found them.

## Done

The app is done when `bun test` and `bun check.ts` pass. Say in `TRIAL.md` whatever you couldn't finish.
