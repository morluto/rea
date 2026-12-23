package sample;

interface Library {
    String read(String text);
}

public final class Document implements Library {
    public String read(String text) {
        return text;
    }

    public int read(int number) {
        return number;
    }
}
