import { describe, expect, it } from 'vitest'
import { format } from '../src/index.ts'
import { dedent, expectFormat } from './utils.ts'

describe('the layout does not depend on the input', () => {
  it('prints the same code the same way, however it was written', () => {
    const squeezed = 'function add(a,b){return a+b}'
    const sprawling = 'function   add (\n  a ,\n\n  b\n)\n{\n  return (a)\n  + b\n}'
    expect(format(squeezed)).toBe('function add(a, b) {\n  return a + b;\n}\n')
    expect(format(sprawling)).toBe(format(squeezed))
  })

  it('keeps one blank line between statements where there were some', () => {
    expectFormat('a()\n\n\n\nb()\nc()', 'a();\n\nb();\nc();\n')
  })

  it('normalizes strings and numbers', () => {
    expectFormat(String.raw`x = ['a', "it's", 'say "hi"', 'tab\d', "\'"]`, String.raw`x = ["a", "it's", 'say "hi"', "tabd", "'"];` + '\n')
    expectFormat(`x = 'a'`, `x = 'a';\n`, { singleQuote: true })
    expectFormat('x = [0XAB, 1.50, .5, 5., 1e+10, 1E-05]', 'x = [0xab, 1.5, 0.5, 5, 1e10, 1e-5];\n')
  })

  it('removes parentheses that change nothing and adds the ones that are needed or clearer', () => {
    expectFormat('x = ((a + b)) * c + (d * e)', 'x = (a + b) * c + d * e;\n')
    expectFormat('x = a && b || c', 'x = (a && b) || c;\n')
    expectFormat('x = a * b % c', 'x = (a * b) % c;\n')
    expectFormat('x = a ?? (b || c)', 'x = a ?? (b || c);\n')
    expectFormat('x = a - (b - c)', 'x = a - (b - c);\n')
    expectFormat('x = -(-a)', 'x = -(-a);\n')
    expectFormat('x = (await f()).y', 'x = (await f()).y;\n')
    expectFormat('new (factory())()', 'new (factory())();\n')
    expectFormat('while (m = re.exec(s)) n++', 'while ((m = re.exec(s))) n++;\n')
    expectFormat('({}).toString()', '({}).toString();\n')
    expectFormat('({ a } = b)', '({ a } = b);\n')
    expectFormat('const f = () => ({ a })', 'const f = () => ({ a });\n')
    expectFormat('(function () {})()', '(function () {})();\n')
  })
})

describe('groups: flat if it fits, broken if not', () => {
  it('objects and arrays', () => {
    expectFormat('const user = {name: "Ada", age: 36}', 'const user = { name: "Ada", age: 36 };\n')
    expectFormat(
      'const user = {name: "Ada Lovelace", born: 1815, field: "mathematics", known: "the first program"}',
      dedent`
        const user = {
          name: "Ada Lovelace",
          born: 1815,
          field: "mathematics",
          known: "the first program",
        };
      `,
    )
  })

  it('keeps an object expanded if the input had a newline after `{`', () => {
    expectFormat('const a = {\n  b: 1 }', 'const a = {\n  b: 1,\n};\n')
    expectFormat('const a = { b: 1,\n}', 'const a = { b: 1 };\n')
  })

  it('unquotes keys that do not need quotes', () => {
    expectFormat(`x = { "a": 1, 'b-c': 2, "$d": 3 }`, 'x = { a: 1, "b-c": 2, $d: 3 };\n')
  })

  it('fills arrays of numbers and breaks tables', () => {
    expectFormat(
      'const primes = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79]',
      dedent`
        const primes = [
          2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71,
          73, 79,
        ];
      `,
    )
    expectFormat('const m = [[1, 0], [0, 1]]', 'const m = [\n  [1, 0],\n  [0, 1],\n];\n')
  })

  it('breaks the outermost group first', () => {
    expectFormat(
      'const config = { server: { port: 8080, host: "localhost" }, debug: true, features: ["a", "b"] }',
      dedent`
        const config = {
          server: { port: 8080, host: "localhost" },
          debug: true,
          features: ["a", "b"],
        };
      `,
    )
  })

  it('respects printWidth, tabs and trailing commas', () => {
    const input = 'call(first, second, third)'
    expect(format(input, { printWidth: 20 })).toBe('call(\n  first,\n  second,\n  third,\n);\n')
    expect(format(input, { printWidth: 20, useTabs: true, trailingComma: 'none' })).toBe('call(\n\tfirst,\n\tsecond,\n\tthird\n);\n')
    expect(format('const o = {a: 1, bb: 2}', { printWidth: 15, trailingComma: 'es5', bracketSpacing: false })).toBe('const o = {\n  a: 1,\n  bb: 2,\n};\n')
  })
})

describe('assignments', () => {
  it('breaks after the operator for chains of operators and strings', () => {
    expectFormat(
      'const isValid = user.age >= 18 && user.country === "BR" && !user.banned && user.verified',
      dedent`
        const isValid =
          user.age >= 18 && user.country === "BR" && !user.banned && user.verified;
      `,
    )
    expectFormat(
      'const isAllowed = user.age >= 18 && user.country === "BR" && !user.banned && user.email.verified',
      dedent`
        const isAllowed =
          user.age >= 18 &&
          user.country === "BR" &&
          !user.banned &&
          user.email.verified;
      `,
    )
    expectFormat(
      'const message = "a longer string that will not fit on the same line as its name"',
      'const message =\n  "a longer string that will not fit on the same line as its name";\n',
    )
  })

  it('keeps the right side on the line when its first line fits (fluid)', () => {
    expectFormat(
      'const result = computeSomething(firstArgument, secondArgument, thirdArgument, fourth)',
      dedent`
        const result = computeSomething(
          firstArgument,
          secondArgument,
          thirdArgument,
          fourth,
        );
      `,
    )
  })

  it('breaks complex destructuring on the left, and nested patterns always', () => {
    expectFormat(
      'const { data, error, isLoading: loading, refetch = noop, status, ok } = useQuery(["todos", id], fetchTodos)',
      dedent`
        const {
          data,
          error,
          isLoading: loading,
          refetch = noop,
          status,
          ok,
        } = useQuery(["todos", id], fetchTodos);
      `,
    )
    expectFormat('const { a: { b } } = c', 'const {\n  a: { b },\n} = c;\n')
  })

  it('puts each declarator on its own line when they have values', () => {
    expectFormat('let a = 1, b = 2', 'let a = 1,\n  b = 2;\n')
    expectFormat('let a, b', 'let a, b;\n')
  })
})

describe('calls', () => {
  it('hugs a last function argument', () => {
    expectFormat(
      'app.get("/users/:id", async (req, res) => { const user = await db.find(req.params.id); res.json(user) })',
      dedent`
        app.get("/users/:id", async (req, res) => {
          const user = await db.find(req.params.id);
          res.json(user);
        });
      `,
    )
  })

  it('hugs a last object argument', () => {
    expectFormat(
      'const store = createStore({ state: initialState, reducers: allReducers, middleware: [logger] })',
      dedent`
        const store = createStore({
          state: initialState,
          reducers: allReducers,
          middleware: [logger],
        });
      `,
    )
  })

  it('puts an arrow body on the next line when the hugged arrow does not fit', () => {
    expectFormat(
      'const results = items.map((item) => transform(item, options, somethingElse, anotherThing))',
      dedent`
        const results = items.map((item) =>
          transform(item, options, somethingElse, anotherThing),
        );
      `,
    )
  })

  it('hugs a first function argument, and React hooks', () => {
    expectFormat('setTimeout(() => { tick() }, 500)', 'setTimeout(() => {\n  tick();\n}, 500);\n')
    expectFormat(
      'useEffect(() => { const id = subscribe(source); return () => unsubscribe(id) }, [source])',
      dedent`
        useEffect(() => {
          const id = subscribe(source);
          return () => unsubscribe(id);
        }, [source]);
      `,
    )
  })

  it('breaks all arguments when two of them are functions', () => {
    expectFormat(
      'promise.then(function (result) { use(result) }, function (error) { report(error) })',
      dedent`
        promise.then(
          function (result) {
            use(result);
          },
          function (error) {
            report(error);
          },
        );
      `,
    )
  })

  it('hugs a lone destructured parameter', () => {
    expectFormat(
      'function Button({ label, onClick, disabled, variant, size, icon, children, ref }) {}',
      dedent`
        function Button({
          label,
          onClick,
          disabled,
          variant,
          size,
          icon,
          children,
          ref,
        }) {}
      `,
    )
  })
})

describe('member chains', () => {
  it('keeps short chains on one line', () => {
    expectFormat('const names = users.filter(isActive).map(getName)', 'const names = users.filter(isActive).map(getName);\n')
    expectFormat('z.object({ name: z.string() }).strict()', 'z.object({ name: z.string() }).strict();\n')
  })

  it('puts one call per line in a fluent chain with functions', () => {
    expectFormat(
      'fetch(url).then((res) => res.json()).then((data) => render(data))',
      dedent`
        fetch(url)
          .then((res) => res.json())
          .then((data) => render(data));
      `,
    )
  })

  it('breaks a long chain, keeping a short head on the first line', () => {
    expectFormat(
      'const total = this.items.filter((item) => item.active).map((item) => item.price).reduce(sum, 0)',
      dedent`
        const total = this.items
          .filter((item) => item.active)
          .map((item) => item.price)
          .reduce(sum, 0);
      `,
    )
    expectFormat(
      'Object.keys(someObject).filter(isRelevant).forEach(processEachKey).finally(done).then(x)',
      dedent`
        Object.keys(someObject)
          .filter(isRelevant)
          .forEach(processEachKey)
          .finally(done)
          .then(x);
      `,
    )
  })
})

describe('statements', () => {
  it('breaks inside the parentheses of an if', () => {
    expectFormat(
      'if (someCondition && anotherCondition || yetAnotherCondition && theLastCondition) { go() }',
      dedent`
        if (
          (someCondition && anotherCondition) ||
          (yetAnotherCondition && theLastCondition)
        ) {
          go();
        }
      `,
    )
  })

  it('wraps a returned chain in parentheses when it breaks', () => {
    expectFormat(
      'function f() { return someCondition && anotherCondition && yetAnotherCondition && theVeryLastOne }',
      dedent`
        function f() {
          return (
            someCondition && anotherCondition && yetAnotherCondition && theVeryLastOne
          );
        }
      `,
    )
  })

  it('prints control flow', () => {
    expectFormat(
      'if (a) b(); else if (c) { d() } else e()\nfor (const x of xs) { if (!x) continue }\nfor (;;) {}\ndo { i++ } while (i < 3)',
      dedent`
        if (a) b();
        else if (c) {
          d();
        } else e();
        for (const x of xs) {
          if (!x) continue;
        }
        for (;;) {}
        do {
          i++;
        } while (i < 3);
      `,
    )
    expectFormat(
      'switch (k) { case 1: a(); break\n\ncase 2: { b() } default: c() }\ntry { a() } catch { b() } finally { c() }',
      dedent`
        switch (k) {
          case 1:
            a();
            break;

          case 2: {
            b();
          }
          default:
            c();
        }
        try {
          a();
        } catch {
          b();
        } finally {
          c();
        }
      `,
    )
  })

  it('indents nested ternaries', () => {
    expectFormat(
      'const animal = isBird ? "bird" : isCat ? "cat" : isDog ? "dog" : "probably a fish or something else"',
      dedent`
        const animal = isBird
          ? "bird"
          : isCat
            ? "cat"
            : isDog
              ? "dog"
              : "probably a fish or something else";
      `,
    )
  })

  it('aligns what a ternary branch breaks into after its `? ` or `: `', () => {
    expectFormat(
      'const items = list.length === 0 ? [] : list.map((item) => ({ id: item.id, label: item.title.trim() }))',
      dedent`
        const items =
          list.length === 0
            ? []
            : list.map((item) => ({ id: item.id, label: item.title.trim() }));
      `,
    )
    expectFormat(
      'return visible.length === 0 ? null : visible.map((todo) => ({ id: todo.id, label: todo.title.trim(), done: todo.done }))',
      dedent`
        return visible.length === 0
          ? null
          : visible.map((todo) => ({
              id: todo.id,
              label: todo.title.trim(),
              done: todo.done,
            }));
      `,
    )
  })

  it('prints imports and exports', () => {
    expectFormat(
      `import React, {useState} from 'react'\nimport * as path from "node:path"\nimport "./side-effect"\nimport { aVeryLongNameThatIsImportedFromSomewhereFarAwayInTheCodebase } from "../../../somewhere"\nexport { a as b, c }\nexport * from './x'\nexport default function () {}`,
      dedent`
        import React, { useState } from "react";
        import * as path from "node:path";
        import "./side-effect";
        import { aVeryLongNameThatIsImportedFromSomewhereFarAwayInTheCodebase } from "../../../somewhere";
        export { a as b, c };
        export * from "./x";
        export default function () {}
      `,
    )
  })

  it('prints template literals as written, their expressions on one line', () => {
    expectFormat('const t = `Hello ${ user.firstName   +  " " + user.lastName }!\n  line two`', 'const t = `Hello ${user.firstName + " " + user.lastName}!\n  line two`;\n')
  })

  it('prints without semicolons, protecting lines that would join the previous one', () => {
    expectFormat('const a = 1;\n[1, 2].forEach(log);\n(x || y).z()', 'const a = 1\n;[1, 2].forEach(log)\n;(x || y).z()\n', { semi: false })
  })

  it('omits arrow parentheses with arrowParens: avoid', () => {
    expectFormat('const f = (x) => x * 2', 'const f = x => x * 2;\n', { arrowParens: 'avoid' })
  })

  it('reports syntax errors with a position', () => {
    expect(() => format('const a = ;')).toThrow('Unexpected token ";" (1:11)')
    expect(() => format('class A {}')).toThrow('Classes are not part of this model')
  })
})
