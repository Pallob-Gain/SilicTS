# Make the counter count by two

Open `src/app.tsx` and find the **Tap here** button. Change its event handler to this.

```tsx
onClick={() => taps.value += 2}
```

Save the file, close the simulator if it is open and choose **Simulate**. Tap twice to reach 4, then choose **Reset**.

The text reads `taps.value`. SilicTS updates it whenever the button changes that value.
