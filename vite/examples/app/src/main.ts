// The entry. It accepts updates of the counter module: editing counter.ts
// swaps the button's behavior without reloading the page or losing the count.
import { mount, type Counter } from './counter.ts'
import { formatCount } from './format.ts'
import { title } from './config.json'
import logo from './logo.svg'
import './app.css'

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `<img src="${logo}" width="48" alt=""><h1>${title}</h1><button></button><p></p>`
let counter: Counter = mount(app.querySelector('button')!, (n) => {
  app.querySelector('p')!.textContent = formatCount(n)
})

if (import.meta.hot) {
  import.meta.hot.accept('./counter.ts', (next) => {
    counter = next.mount(app.querySelector('button')!, counter.onChange, counter.count)
  })
}

console.log(`mode: ${import.meta.env.MODE}`)
