package fixtures;

public final class Probe<T> {
    public T relay(T value) {
        return value;
    }

    public Runnable callback() {
        return () -> System.out.println("JVM inspection fixture");
    }
}
