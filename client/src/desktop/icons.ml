// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Native, DPI-sized artwork: a light bridge and a visible red/green lamp.
package desktop.icons
import desktop.win32 as win

function pixel(x, y, online)
  // Coordinates use a 32 by 32 design grid. Opaque colors are BGRA values.
  color = 0
  if x >= 2 and x <= 29 and y >= 2 and y <= 29 then
    cornerX = 0; cornerY = 0
    if x < 7 then cornerX = 7 - x else if x > 24 then cornerX = x - 24 end if
    if y < 7 then cornerY = 7 - y else if y > 24 then cornerY = y - 24 end if
    if cornerX * cornerX + cornerY * cornerY <= 25 then color = 4280690218 end if
  end if
  bridge = false
  if x >= 4 and x <= 25 and y >= 18 and y <= 20 then bridge = true end if
  if ((x >= 8 and x <= 10) or (x >= 20 and x <= 22)) and y >= 7 and y <= 25 then bridge = true end if
  // Suspension cable descends toward its center between the two towers.
  if x >= 10 and x <= 20 then
    curve = 14 - ((x - 15) * (x - 15)) / 5
    if y >= curve and y <= curve + 1.6 then bridge = true end if
    if ((x >= 12 and x <= 13) or (x >= 17 and x <= 18)) and y >= curve and y <= 19 then bridge = true end if
  end if
  if bridge then color = 4292932075 end if
  lamp = (x - 25) * (x - 25) + (y - 25) * (y - 25)
  if lamp <= 45 then color = 4294704382 end if
  if lamp <= 29 then
    if online then color = 4280532830 else color = 4293871691 end if
  end if
  if lamp <= 3 and x < 25 and y < 25 then color = 4294572537 end if
  return color
end function

function create(instance, size, online)
  if size < 16 then size = 16 end if
  if size > 96 then size = 96 end if
  pixels = bytes(size * size * 4, 0)
  // CreateIcon uses CreateBitmap's WORD-aligned scanlines, including its
  // monochrome mask (not the DWORD alignment used by a DIB resource).
  // https://learn.microsoft.com/en-us/windows/win32/api/wingdi/nf-wingdi-createbitmap
  stride = ((size + 15) >> 4) * 2
  mask = bytes(stride * size, 255)
  y = 0
  while y < size
    x = 0
    while x < size
      red = 0; green = 0; blue = 0; alpha = 0
      sy = 0
      while sy < 2
        sx = 0
        while sx < 2
          color = pixel((x * 2 + sx + 0.5) * 16 / size, (y * 2 + sy + 0.5) * 16 / size, online)
          if color != 0 then
            blue = blue + (color & 255); green = green + ((color >> 8) & 255); red = red + ((color >> 16) & 255)
            alpha = alpha + 255
          end if
          sx = sx + 1
        end while
        sy = sy + 1
      end while
      at = ((size - y - 1) * size + x) * 4
      // Premultiplied edge color avoids dark halos in the notification area.
      pixels[at] = blue >> 2; pixels[at + 1] = green >> 2; pixels[at + 2] = red >> 2; pixels[at + 3] = alpha >> 2
      if alpha > 0 then
        mi = (size - y - 1) * stride + (x >> 3)
        mask[mi] = mask[mi] & (255 ^ (128 >> (x & 7)))
      end if
      x = x + 1
    end while
    y = y + 1
  end while
  result = win.createIcon(instance, size, size, 1, 32, mask, pixels)
  if result == 0 then return error(717, "Cannot create notification-area icon") end if
  return result
end function
