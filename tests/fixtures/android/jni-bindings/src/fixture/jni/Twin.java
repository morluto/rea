package fixture.jni;

public final class Twin {
  private Twin() {}

  public static native int ambiguous(int value);
}
