"""uVM retained dashboard drawing widgets. Project license not yet selected."""

import math
import tkinter as tk
from tkinter import font as tkfont


def rounded_points(left, top, right, bottom, radius):
    """Bound a smooth rounded outline inside its rectangular allocation."""
    right, bottom = max(left, right), max(top, bottom)
    radius = max(0, min(radius, (right - left) / 2, (bottom - top) / 2))
    return (
        left + radius, top, right - radius, top, right, top,
        right, top + radius, right, bottom - radius, right, bottom,
        right - radius, bottom, left + radius, bottom, left, bottom,
        left, bottom - radius, left, top + radius, left, top,
    )


class RoundedView(tk.Frame):
    """Paint a panel behind native content; descendants are not shape-clipped."""

    def __init__(self, master, *, background, surround, radius, border_width, border_color):
        super().__init__(master, background=background, borderwidth=0)
        self.radius = radius
        self.border_width = border_width
        self.canvas = tk.Canvas(self, background=surround, borderwidth=0, highlightthickness=0)
        self.canvas.place(x=0, y=0, relwidth=1, relheight=1)
        self.shape = self.canvas.create_polygon(
            rounded_points(0, 0, 1, 1, 0), smooth=True, splinesteps=24,
            fill=background, outline=border_color if border_width else "", width=border_width,
        )
        self.canvas.bind("<Configure>", self._draw)

    def _draw(self, event):
        inset = self.border_width / 2
        self.canvas.coords(self.shape, *rounded_points(
            inset, inset, event.width - inset, event.height - inset, self.radius,
        ))


class RoundedButton(tk.Canvas):
    """A retained native canvas button with mouse, keyboard and invoke support."""

    def __init__(self, master, *, text, command, background, surround, foreground,
                 font, padding, radius, border_width, border_color, text_align="center"):
        self._text = text
        self._button_state = "normal"
        self._command = command
        self._fill = background
        self._foreground = foreground
        self._border_color = border_color
        self._border_width = border_width
        self._radius = radius
        self._padding = max(padding, border_width)
        self._align = text_align
        self._font = tkfont.Font(root=master, font=font)
        lines = text.split("\n")
        width = min(4096, max(1, max(self._font.measure(line) for line in lines) + self._padding * 2 + 4))
        height = min(4096, max(1, self._font.metrics("linespace") * len(lines) + self._padding * 2 + 4))
        super().__init__(master, width=width, height=height, background=surround,
                         borderwidth=0, highlightthickness=0, takefocus=True, cursor="hand2")
        self.shape = self.create_polygon(
            rounded_points(0, 0, 1, 1, 0), smooth=True, splinesteps=24,
            fill=background, outline=border_color if border_width else "", width=border_width,
        )
        self.label = self.create_text(0, 0, text=text, fill=foreground, font=self._font,
                                      justify=text_align, anchor={"left": "w", "center": "center", "right": "e"}[text_align])
        self.bind("<Configure>", self._draw)
        self.bind("<Button-1>", self._activate)
        self.bind("<Return>", self._activate)
        self.bind("<space>", self._activate)
        self.bind("<FocusIn>", self._focus)
        self.bind("<FocusOut>", self._focus)

    def _draw(self, _event=None):
        width, height = self.winfo_width(), self.winfo_height()
        inset = max(self._border_width, 2 if self.focus_get() is self else 0) / 2
        self.coords(self.shape, *rounded_points(inset, inset, width - inset, height - inset, self._radius))
        x = self._padding if self._align == "left" else width - self._padding if self._align == "right" else width / 2
        self.coords(self.label, x, height / 2)

    def _focus(self, _event=None):
        focused = self.focus_get() is self and self._button_state != "disabled"
        self.itemconfigure(self.shape, outline=self._foreground if focused else self._border_color if self._border_width else "",
                           width=max(2, self._border_width) if focused else self._border_width)
        self._draw()

    def _activate(self, _event=None):
        if self._button_state != "disabled":
            self.focus_set()
            self.invoke()
        return "break"

    def invoke(self):
        if self._button_state != "disabled":
            return self._command()
        return None

    def configure(self, cnf=None, **kwargs):
        if isinstance(cnf, dict):
            kwargs = {**cnf, **kwargs}
            cnf = None
        if "text" in kwargs:
            self._text = kwargs.pop("text")
            self.itemconfigure(self.label, text=self._text)
            lines = self._text.split("\n")
            super().configure(
                width=min(4096, max(1, max(self._font.measure(line) for line in lines) + self._padding * 2 + 4)),
                height=min(4096, max(1, self._font.metrics("linespace") * len(lines) + self._padding * 2 + 4)),
            )
        if "state" in kwargs:
            state = kwargs.pop("state")
            if state not in ("normal", "disabled"):
                raise ValueError("Button state must be normal or disabled")
            self._button_state = state
            super().configure(takefocus=state != "disabled", cursor="hand2" if state != "disabled" else "")
            self.itemconfigure(self.label, fill=self._foreground if state != "disabled" else "#858585")
            self._focus()
        if kwargs or cnf is not None:
            return super().configure(cnf, **kwargs)
        return None

    config = configure

    def cget(self, key):
        if key == "text":
            return self._text
        if key == "state":
            return self._button_state
        return super().cget(key)


class ProgressWidget(tk.Canvas):
    """Bounded progress drawing; values come from the VM, never a host timer."""

    def __init__(self, master, *, value, variant, width, height, fill, track, surround):
        self.value = value
        self.variant = variant
        self._fill = fill
        self._track = track
        super().__init__(master, width=width, height=height, background=surround,
                         borderwidth=0, highlightthickness=0, takefocus=False)
        if variant == "ring":
            self.track_item = self.create_oval(0, 0, 1, 1, outline=track)
            self.fill_item = self.create_arc(0, 0, 1, 1, start=90, style="arc", outline=fill)
            self.full_item = self.create_oval(0, 0, 1, 1, outline=fill, state="hidden")
            self.label = self.create_text(0, 0, fill=fill)
        else:
            self.track_item = self.create_polygon(rounded_points(0, 0, 1, 1, 0), fill=track, outline="", smooth=True, splinesteps=24)
            self.fill_item = self.create_polygon(rounded_points(0, 0, 1, 1, 0), fill=fill, outline="", smooth=True, splinesteps=24)
            self.full_item = self.label = None
        self.bind("<Configure>", self._draw)

    def set_value(self, value):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 100:
            raise ValueError("Progress value must be finite and between 0 and 100")
        self.value = value
        self._draw()

    def _draw(self, _event=None):
        width, height = max(1, self.winfo_width()), max(1, self.winfo_height())
        if self.variant == "ring":
            diameter = min(width, height)
            stroke = max(1, min(24, diameter / 12))
            left, top = (width - diameter) / 2 + stroke / 2, (height - diameter) / 2 + stroke / 2
            bounds = (left, top, left + max(0, diameter - stroke), top + max(0, diameter - stroke))
            for item in (self.track_item, self.fill_item, self.full_item):
                self.coords(item, *bounds)
                self.itemconfigure(item, width=stroke)
            self.itemconfigure(self.fill_item, extent=-self.value * 3.6, state="normal" if 0 < self.value < 100 else "hidden")
            self.itemconfigure(self.full_item, state="normal" if self.value == 100 else "hidden")
            self.coords(self.label, width / 2, height / 2)
            self.itemconfigure(self.label, text=f"{math.floor(self.value + 0.5)}%", font=("Segoe UI", -max(1, min(36, round(diameter / 4))), "bold"))
        else:
            self.coords(self.track_item, *rounded_points(0, 0, width, height, height / 2))
            self.coords(self.fill_item, *rounded_points(0, 0, width * self.value / 100, height, height / 2))
            self.itemconfigure(self.fill_item, state="normal" if self.value > 0 else "hidden")
