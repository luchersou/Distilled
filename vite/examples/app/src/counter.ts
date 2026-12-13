export interface Counter {
  count: number
  onChange: (count: number) => void
}

export function mount(button: HTMLButtonElement, onChange: (count: number) => void, start = 0): Counter {
  const counter = { count: start, onChange }
  button.textContent = `count is ${counter.count}`
  button.onclick = () => {
    counter.count += 1
    button.textContent = `count is ${counter.count}`
    onChange(counter.count)
  }
  return counter
}
