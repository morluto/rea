(module
  (type (;0;) (func))
  (import "env" "foo" (func $foo (;0;) (type 0)))
  (memory (;0;) 1)
  (export "memory" (memory 0))
  (export "run" (func 1))
  (func (;1;) (type 0)
    call $foo
  )
  (@custom "test" (after code) "payload")
)
